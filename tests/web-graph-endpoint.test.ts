import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createWebServer } from "../apps/web/src/server/index";
import { closeRegistryDb as closeWebRegistryDb } from "../apps/web/src/server/sqlite";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
} from "../packages/db/src/sqlite";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";
import { webRequest } from "./helpers/web-request";
import { rmTempDir } from "./helpers/temp-cleanup";

const app = createWebServer();
let registryRoot: string;
let workspaceRoot: string;
let workspaceId: string;

const files: Record<string, string> = {
  "src/main.ts": [
    'import { helper } from "./util";',
    "export function run(): number {",
    "  return helper(1);",
    "}",
  ].join("\n"),
  "src/util.ts": [
    'import { twice } from "./math";',
    "export function helper(value: number): number {",
    "  return twice(value);",
    "}",
  ].join("\n"),
  "src/math.ts": [
    "export function twice(value: number): number {",
    "  return value * 2;",
    "}",
  ].join("\n"),
  "README.md": "# Fixture\n\nNo imports here.\n",
};

beforeEach(async () => {
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-web-graph-reg-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-web-graph-ws-"));
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
  process.env.EMBEDDING_PROVIDER = "none";
  closeRegistryDb();
  closeWebRegistryDb();
  closeAllWorkspaceDbs();
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(workspaceRoot, rel)), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, rel), content);
  }
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  workspaceId = workspace.id;
  await indexWorkspace({ workspaceId });
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeWebRegistryDb();
  closeRegistryDb();
  rmTempDir(registryRoot);
  rmTempDir(workspaceRoot);
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.EMBEDDING_PROVIDER;
});

type GraphBody = {
  view: string;
  nodes: Array<{ id: string; label: string; type: string; degree: number }>;
  edges: Array<{ source: string; target: string; type: string }>;
  totalNodes: number;
  totalEdges: number;
  focus?: { query: string; depth: number; seedIds: string[] };
};

async function getGraph(query: string): Promise<{ status: number; body: GraphBody }> {
  const response = await webRequest(app, `/api/workspaces/${workspaceId}/graph${query}`);
  return { status: response.status, body: (await response.json()) as GraphBody };
}

function edgeLabels(body: GraphBody): string[] {
  const labels = new Map(body.nodes.map((node) => [node.id, node.label]));
  return body.edges
    .map((edge) => `${labels.get(edge.source)} -${edge.type}-> ${labels.get(edge.target)}`)
    .sort();
}

describe("GET /api/workspaces/:id/graph", () => {
  it("defaults to files and the imports between them", async () => {
    const { status, body } = await getGraph("");

    expect(status).toBe(200);
    expect(body.view).toBe("files");
    expect(new Set(body.nodes.map((node) => node.type))).toEqual(new Set(["file"]));
    expect(body.nodes.map((node) => node.label).sort()).toEqual([
      "README.md",
      "src/main.ts",
      "src/math.ts",
      "src/util.ts",
    ]);
    expect(edgeLabels(body)).toEqual([
      "src/main.ts -imports-> src/util.ts",
      "src/util.ts -imports-> src/math.ts",
    ]);
    expect(body.totalNodes).toBe(4);
    expect(body.totalEdges).toBe(2);
    // The most connected file comes first, so it survives the node cap.
    expect(body.nodes[0]!.label).toBe("src/util.ts");
  });

  it("keeps the most connected files when the cap is hit", async () => {
    const { body } = await getGraph("?limit=1");

    expect(body.nodes.map((node) => node.label)).toEqual(["src/util.ts"]);
    expect(body.edges).toEqual([]);
    expect(body.totalNodes).toBe(4);
  });

  it("never lets a negative or invalid limit lift the cap", async () => {
    const negative = await getGraph("?limit=-1&edgeLimit=-1");
    expect(negative.body.nodes.map((node) => node.label)).toEqual(["src/util.ts"]);
    expect(negative.body.edges).toEqual([]);

    const invalid = await getGraph("?limit=abc");
    expect(invalid.body.nodes).toHaveLength(4);
  });

  it("applies the edge cap in the files view", async () => {
    const { body } = await getGraph("?edgeLimit=1");
    expect(body.nodes).toHaveLength(4);
    expect(body.edges).toHaveLength(1);
  });

  it("returns every node type with view=full", async () => {
    const { body } = await getGraph("?view=full");

    expect(body.view).toBe("full");
    const types = new Set(body.nodes.map((node) => node.type));
    expect(types.has("file")).toBe(true);
    expect(types.has("symbol")).toBe(true);
    expect(new Set(body.edges.map((edge) => edge.type)).has("calls")).toBe(true);
  });
});

describe("graph cap", () => {
  it("keeps the most connected nodes and the edges between them in the full view", async () => {
    const { body } = await getGraph("?view=full&limit=2");

    // util.ts and helper both have three edges; files sort before symbols on a tie.
    expect(body.nodes.map((node) => node.label)).toEqual(["src/util.ts", "helper"]);
    expect(edgeLabels(body)).toEqual(["src/util.ts -defines-> helper"]);
    expect(body.totalNodes).toBe(7);
  });

  it("keeps the edges between the best connected nodes when edges are capped", async () => {
    const { body } = await getGraph("?view=full&edgeLimit=1");

    expect(body.nodes).toHaveLength(7);
    // Of all edges, util.ts -> helper is the one whose weaker end has the highest degree (3).
    expect(edgeLabels(body)).toEqual(["src/util.ts -defines-> helper"]);
  });
});

describe("GET /api/workspaces/:id/graph/focus", () => {
  it("returns a symbol with its direct neighbours", async () => {
    const { status, body } = await getGraph("/focus?node=helper");

    expect(status).toBe(200);
    expect(body.view).toBe("focus");
    expect(body.focus?.depth).toBe(1);
    expect(body.focus?.seedIds).toHaveLength(1);
    const seed = body.nodes.find((node) => node.id === body.focus?.seedIds[0]);
    expect(seed?.label).toBe("helper");
    expect(edgeLabels(body)).toEqual([
      "helper -calls-> twice",
      "run -calls-> helper",
      "src/util.ts -defines-> helper",
    ]);
  });

  it("walks two hops with depth=2", async () => {
    const one = await getGraph("/focus?node=src/math.ts");
    const two = await getGraph("/focus?node=src/math.ts&depth=2");

    expect(one.body.nodes.map((node) => node.label)).not.toContain("src/main.ts");
    expect(two.body.focus?.depth).toBe(2);
    expect(two.body.nodes.map((node) => node.label)).toContain("src/main.ts");
    expect(two.body.nodes.length).toBeGreaterThan(one.body.nodes.length);
  });

  it("returns an empty graph for an unknown node and 400 without one", async () => {
    const unknown = await getGraph("/focus?node=doesNotExist");
    expect(unknown.status).toBe(200);
    expect(unknown.body.nodes).toEqual([]);
    expect(unknown.body.focus?.seedIds).toEqual([]);

    const missing = await webRequest(app, `/api/workspaces/${workspaceId}/graph/focus`);
    expect(missing.status).toBe(400);
  });
});
