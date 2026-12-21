import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, promises as fs, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { getEmbeddedAssets, getEmbeddedFile } from "@openez-graph/config";

function getDirname(): string {
  try {
    if (typeof import.meta !== "undefined" && import.meta.url) {
      return path.dirname(new URL(import.meta.url).pathname);
    }
  } catch {
    // import.meta not available (CJS)
  }
  // CJS: __dirname is a global, use it directly
  if (typeof __dirname !== "undefined") {
    return __dirname;
  }
  return process.cwd();
}

const serverDir = getDirname();

import {
  countWorkspaceDocuments,
  countWorkspaceMemories,
  deleteWorkspaceMemory,
  ensureRegistryWorkspace,
  getLatestGraphRun,
  getLatestIndexRun,
  getWorkspaceQueryMetrics,
  getRecentGraphRuns,
  getRecentIndexRuns,
  getRegistryWorkspace,
  getWorkspaceCounts,
  getWorkspaceFileGraph,
  getWorkspaceGraphOptimized,
  getWorkspaceMemory,
  insertWorkspaceMemory,
  isUsableWorkspaceRoot,
  listRegistryWorkspaces,
  closeWorkspaceDb,
  listWorkspaceDocuments,
  listWorkspaceMemories,
  resolveRegistryDbPath,
  searchWorkspaceMemories,
  setRegistryWorkspacePinned,
} from "./sqlite";

import {
  LOCAL_EMBEDDING_MODELS,
  codeQuery,
  loadRankRules,
  normalizeMemoryInput,
  sinkLowered,
} from "@openez-graph/core";
import {
  createRegistryRepository,
  createWorkspaceRepository,
  isFilesystemRoot,
  removeWorkspace,
} from "@openez-graph/db";
import { ensureGraphReady, indexWorkspaceWithGraph } from "@openez-graph/indexer";

const app = new Hono();

// The server binds to loopback, but any page in the user's browser can still reach it, so every
// request has to prove it comes from the dashboard page this process served:
// - Host must be a loopback name with this server's port. A DNS-rebinding page (evil.example
//   resolving to 127.0.0.1) sends its own host name, and another local port is another site.
// - State-changing requests must carry an Origin (or Referer) that is this server's own page.
//   The Vite dev server's origin is accepted only in dev mode.
// - Every /api request must send the per-process token that is injected into index.html. A
//   cross-site page cannot read that page, and a form POST cannot set custom headers.
const DEFAULT_PORT = 11368;
const VITE_DEV_PORT = 5173;
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
export const WEB_TOKEN_HEADER = "X-Openez-Token";
// A fresh secret per server process, written into the dashboard page. Another website cannot
// read the page across origins, so it cannot learn the token or call the API with it.
const WEB_TOKEN = randomBytes(32).toString("hex");
const WEB_TOKEN_BYTES = Buffer.from(WEB_TOKEN);

/** The token this process expects in the X-Openez-Token header of every /api request. */
export function getWebToken(): string {
  return WEB_TOKEN;
}

/** Host header values (`host[:port]`) that address one of the loopback names on `port`. */
function loopbackAuthorities(port: number): string[] {
  return LOOPBACK_HOSTS.flatMap((host) =>
    port === 80 ? [host, `${host}:80`] : [`${host}:${port}`],
  );
}

function allowedOrigins(serverPort: number, devMode: boolean): Set<string> {
  const ports = devMode ? [serverPort, VITE_DEV_PORT] : [serverPort];
  return new Set(
    ports.flatMap((port) =>
      loopbackAuthorities(port)
        .filter((authority) => !authority.endsWith(":80"))
        .map((authority) => `http://${authority}`),
    ),
  );
}

function requestAuthority(c: Context): string {
  const host = c.req.header("host");
  if (host !== undefined) return host.trim().toLowerCase();
  try {
    return new URL(c.req.url).host.toLowerCase();
  } catch {
    return "";
  }
}

function requestPageOrigin(c: Context): string | null {
  const origin = c.req.header("origin");
  if (origin !== undefined) return origin.trim().toLowerCase();
  const referer = c.req.header("referer");
  if (referer === undefined) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

/** Compares in constant time, so response timing does not reveal how much of a guess matched. */
function hasValidToken(c: Context): boolean {
  const sent = Buffer.from(c.req.header(WEB_TOKEN_HEADER) ?? "");
  return sent.length === WEB_TOKEN_BYTES.length && timingSafeEqual(sent, WEB_TOKEN_BYTES);
}

const forbidden = (c: Context, reason: string) =>
  c.json(
    { error: `Forbidden: ${reason}. Open the dashboard from its own address and reload.` },
    403,
  );

/**
 * Adds the host, origin, CORS and token checks to `server`. Each server keeps its own port and
 * dev flag, so creating another server never changes the checks of one already running.
 */
function useSecurityChecks(server: Hono, serverPort: number, devMode: boolean): void {
  const authorities = loopbackAuthorities(serverPort);
  const origins = allowedOrigins(serverPort, devMode);

  server.use("*", async (c, next) => {
    // DNS rebinding: a website can point its own hostname at 127.0.0.1, but the browser still
    // sends that hostname as Host, so only our loopback names with our own port get through.
    if (!authorities.includes(requestAuthority(c))) {
      return forbidden(c, "request was not addressed to the local OpenEZ server");
    }
    if (!SAFE_METHODS.has(c.req.method)) {
      // CSRF: a form on another website can post here without reading the answer, so every
      // write must come from our own page.
      const origin = requestPageOrigin(c);
      if (!origin || !origins.has(origin)) {
        return forbidden(c, "request did not come from the local OpenEZ UI");
      }
    }
    await next();
  });

  server.use(
    "/*",
    cors({
      origin: (origin) => (origins.has(origin.toLowerCase()) ? origin : null),
      allowHeaders: ["Content-Type", WEB_TOKEN_HEADER],
    }),
  );

  server.use("/api/*", async (c, next) => {
    // Reads are guarded too: without the page's token a request learns nothing about workspaces.
    if (c.req.method !== "OPTIONS" && !hasValidToken(c)) {
      return forbidden(c, "missing or invalid dashboard token");
    }
    await next();
  });
}

const DEFAULT_INCLUDE_GLOBS = [
  "src/**/*.{ts,tsx,js,jsx}",
  "app/**/*.{ts,tsx}",
  "pages/**/*.{ts,tsx}",
  "lib/**/*.{ts,tsx}",
  "**/*.md",
];

const DEFAULT_EXCLUDE_GLOBS = [
  "node_modules/**",
  "**/node_modules/**",
  ".next/**",
  "dist/**",
  "build/**",
  ".git/**",
  "coverage/**",
  "**/.turbo/**",
];

const activeIndexRuns = new Set<string>();

function mapWorkspace(ws: {
  id: string;
  name: string;
  rootPath: string;
  includeGlobs: string;
  excludeGlobs: string;
  status: string;
  indexingStatus: string;
  graphStatus: string;
  lastIndexedAt?: string;
  lastGraphBuiltAt?: string;
  documentCount: number;
  chunkCount: number;
  nodeCount: number;
  edgeCount: number;
  lastError?: string;
  pinnedAt?: string;
  createdAt: string;
  updatedAt: string;
}) {
  return {
    id: ws.id,
    name: ws.name,
    rootPath: ws.rootPath,
    includeGlobs: ws.includeGlobs ? ws.includeGlobs.split("\n").filter(Boolean) : [],
    excludeGlobs: ws.excludeGlobs ? ws.excludeGlobs.split("\n").filter(Boolean) : [],
    status: ws.status,
    indexingStatus: ws.indexingStatus,
    graphStatus: ws.graphStatus,
    lastIndexedAt: ws.lastIndexedAt ? new Date(ws.lastIndexedAt) : null,
    lastGraphBuiltAt: ws.lastGraphBuiltAt ? new Date(ws.lastGraphBuiltAt) : null,
    documentCount: ws.documentCount,
    chunkCount: ws.chunkCount,
    nodeCount: ws.nodeCount,
    edgeCount: ws.edgeCount,
    lastError: ws.lastError ?? null,
    pinnedAt: ws.pinnedAt ?? null,
    createdAt: new Date(ws.createdAt),
    updatedAt: new Date(ws.updatedAt),
  };
}

// Dashboard
app.get("/api/dashboard", (c) => {
  try {
    const target = resolveActiveWorkspace();
    if (!target) {
      return c.json({
        workspace: { id: "", name: "No workspace", root: "" },
        stats: {
          documents: 0,
          chunks: 0,
          graphNodes: 0,
          graphEdges: 0,
          memories: 0,
        },
        recentRuns: [],
        recentDocuments: [],
        recentMemories: [],
        databaseAvailable: false,
      });
    }
    const counts = getWorkspaceCounts(target.rootPath);
    const run = getLatestIndexRun(target.rootPath);
    return c.json({
      workspace: { id: target.id, name: target.name, root: target.rootPath },
      stats: {
        documents: Number(counts.documents),
        chunks: Number(counts.chunks),
        graphNodes: Number(counts.nodes),
        graphEdges: Number(counts.edges),
        memories: Number(counts.memories),
      },
      recentRuns: run ? [run] : [],
      recentDocuments: listWorkspaceDocuments(target.rootPath, 10),
      recentMemories: listWorkspaceMemories(target.rootPath, 10).map((m) => ({
        id: m.id,
        title: m.title,
        source: m.source,
      })),
      databaseAvailable: true,
    });
  } catch (err) {
    console.error("Dashboard error:", err);
    return c.json({
      workspace: { id: "", name: "No workspace", root: "" },
      stats: {
        documents: 0,
        chunks: 0,
        graphNodes: 0,
        graphEdges: 0,
        memories: 0,
      },
      recentRuns: [],
      recentDocuments: [],
      recentMemories: [],
      databaseAvailable: false,
    });
  }
});

// Documents
app.get("/api/documents", (c) => {
  try {
    const limit = Number(c.req.query("limit") ?? 10);
    const offset = Number(c.req.query("offset") ?? 0);
    const ws = resolveActiveWorkspace();
    if (!ws) return c.json({ items: [], totalCount: 0 });
    const items = listWorkspaceDocuments(ws.rootPath, limit, offset);
    const totalCount = countWorkspaceDocuments(ws.rootPath);
    return c.json({ items, totalCount });
  } catch {
    return c.json({ items: [], totalCount: 0 });
  }
});

// Validate path
app.post("/api/validate-path", async (c) => {
  const body = await c.req.json<{ rootPath?: string }>();
  const rootPath = body.rootPath;
  if (!rootPath) return c.json({ valid: false, error: "Path is required" });
  if (isFilesystemRoot(rootPath)) {
    return c.json({ valid: false, error: "The filesystem root cannot be a workspace" });
  }
  try {
    const stats = await fs.stat(rootPath);
    if (!stats.isDirectory()) return c.json({ valid: false, error: "Path is not a directory" });
    return c.json({ valid: true });
  } catch {
    return c.json({
      valid: false,
      error: "Directory does not exist or is not accessible",
    });
  }
});

// Workspaces
app.get("/api/workspaces", (c) => {
  try {
    const dbPath = resolveRegistryDbPath();
    const all = listRegistryWorkspaces();
    const data = all.map((ws) => {
      let latestIndexRun = null;
      let latestGraphRun = null;
      try {
        latestIndexRun = getLatestIndexRun(ws.rootPath);
        latestGraphRun = getLatestGraphRun(ws.rootPath);
      } catch {
        // Skip workspaces with invalid/inaccessible root paths
      }
      return {
        ...mapWorkspace(ws),
        latestIndexRun,
        latestGraphRun,
      };
    });
    return c.json({ ok: true, data });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({
      ok: false,
      error: message,
      dbPath: resolveRegistryDbPath(),
    });
  }
});

app.get("/api/workspaces/:id", (c) => {
  try {
    const id = c.req.param("id");
    const ws = getRegistryWorkspace(id);
    if (!ws) return c.json({ ok: true, data: null });
    const data = {
      ...mapWorkspace(ws),
      latestIndexRun: getLatestIndexRun(ws.rootPath),
      latestGraphRun: getLatestGraphRun(ws.rootPath),
      recentIndexRuns: getRecentIndexRuns(ws.rootPath),
      recentGraphRuns: getRecentGraphRuns(ws.rootPath),
    };
    return c.json({ ok: true, data });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({
      ok: false,
      error: message,
      dbPath: resolveRegistryDbPath(),
    });
  }
});

app.post("/api/workspaces", async (c) => {
  try {
    const body = await c.req.json<{
      name?: string;
      rootPath?: string;
      includeGlobs?: string[];
      excludeGlobs?: string[];
    }>();
    const rootPath = body.rootPath;
    if (!rootPath) return c.json({ success: false, error: "rootPath is required" });
    if (isFilesystemRoot(rootPath)) {
      return c.json({ success: false, error: "The filesystem root cannot be a workspace" });
    }
    try {
      const stats = await fs.stat(rootPath);
      if (!stats.isDirectory()) return c.json({ success: false, error: "Path is not a directory" });
    } catch {
      return c.json({
        success: false,
        error: "Directory does not exist or is not accessible",
      });
    }
    const ws = ensureRegistryWorkspace({
      name: body.name?.trim() || path.basename(rootPath),
      rootPath: path.resolve(rootPath),
      includeGlobs: (body.includeGlobs ?? DEFAULT_INCLUDE_GLOBS).join("\n"),
      excludeGlobs: (body.excludeGlobs ?? DEFAULT_EXCLUDE_GLOBS).join("\n"),
    });
    return c.json({
      success: true,
      workspace: {
        ...mapWorkspace(ws),
        latestIndexRun: null,
        latestGraphRun: null,
      },
    });
  } catch (err) {
    console.error("Failed to create workspace:", err);
    return c.json({ success: false, error: "Failed to create workspace" });
  }
});

app.delete("/api/workspaces/:id", async (c) => {
  try {
    const id = c.req.param("id");
    // Close the web server's cached workspace DB handle before removing,
    // so the native connection doesn't keep the SQLite files locked.
    const ws = getRegistryWorkspace(id);
    if (ws) closeWorkspaceDb(ws.rootPath);
    const report = await removeWorkspace({ id });
    if (!report) return c.json({ success: false, error: "Workspace not found" }, 404);
    return c.json({ success: true, report });
  } catch (err) {
    console.error("Failed to delete workspace:", err);
    return c.json({ success: false, error: "Failed to delete workspace" }, 500);
  }
});

app.patch("/api/workspaces/:id/pin", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json<{ pinned?: boolean }>().catch(() => null);
    if (typeof body?.pinned !== "boolean") {
      return c.json({ success: false, error: "pinned (boolean) is required" }, 400);
    }
    if (!getRegistryWorkspace(id)) {
      return c.json({ success: false, error: "Workspace not found" }, 404);
    }
    setRegistryWorkspacePinned(id, body.pinned);
    return c.json({ success: true });
  } catch (err) {
    console.error("Failed to pin workspace:", err);
    return c.json({ success: false, error: "Failed to pin workspace" });
  }
});

// Workspace index status
app.get("/api/workspaces/:id/index", (c) => {
  const id = c.req.param("id");
  const ws = getRegistryWorkspace(id);
  if (!ws) return c.json(null);
  return c.json({ status: ws.indexingStatus });
});

app.post("/api/workspaces/:id/index", async (c) => {
  const id = c.req.param("id");
  const ws = getRegistryWorkspace(id);
  if (!ws) return c.json({ status: "failed", error: "Workspace not found" }, 404);
  const body = await c.req.json<{ mode?: string }>().catch(() => ({ mode: "incremental" }));
  const mode = body.mode ?? "incremental";
  if (mode !== "incremental" && mode !== "full") {
    return c.json({ status: "failed", error: "Mode must be 'incremental' or 'full'" }, 400);
  }

  if (activeIndexRuns.has(id)) {
    return c.json({ status: "running", error: `Workspace '${id}' is already being indexed` }, 409);
  }

  activeIndexRuns.add(id);
  try {
    const summary = await indexWorkspaceWithGraph({ workspaceId: id, mode });
    return c.json({ ...summary, status: "completed" });
  } catch (error) {
    if (error instanceof Error && error.message.includes("already being indexed")) {
      return c.json({ status: "running", error: error.message }, 409);
    }
    return c.json(
      {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      },
      500,
    );
  } finally {
    activeIndexRuns.delete(id);
  }
});

// Workspace graph
type GraphViewNode = {
  id: string;
  label: string;
  type: string;
  refId?: string | null;
  metadata: Record<string, unknown>;
};
type GraphViewEdge = { id: string; source: string; target: string; type: string; weight: number };

/** Shapes graph rows into the payload the graph page renders. */
function graphViewPayload(
  workspace: { id: string; name: string },
  view: "files" | "full" | "focus",
  nodeRows: GraphViewNode[],
  edgeRows: GraphViewEdge[],
  totals: { totalNodes: number; totalEdges: number },
  extra: Record<string, unknown> = {},
) {
  const validIds = new Set(nodeRows.map((n) => n.id));
  const edges = edgeRows.filter((e) => validIds.has(e.source) && validIds.has(e.target));

  const degreeMap = new Map<string, number>();
  for (const edge of edges) {
    degreeMap.set(edge.source, (degreeMap.get(edge.source) ?? 0) + 1);
    degreeMap.set(edge.target, (degreeMap.get(edge.target) ?? 0) + 1);
  }

  const nodes = nodeRows.map((node) => ({
    id: node.id,
    label: node.label,
    type: node.type,
    degree: degreeMap.get(node.id) ?? 0,
    metadata: node.metadata,
    path: typeof node.metadata?.path === "string" ? node.metadata.path : undefined,
    startLine: typeof node.metadata?.startLine === "number" ? node.metadata.startLine : undefined,
    endLine: typeof node.metadata?.endLine === "number" ? node.metadata.endLine : undefined,
    refId: node.refId ?? null,
  }));

  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    view,
    nodes,
    edges,
    nodeTypes: [...new Set(nodes.map((n) => n.type))].sort(),
    edgeTypes: [...new Set(edges.map((e) => e.type))].sort(),
    totalNodes: totals.totalNodes,
    totalEdges: totals.totalEdges,
    displayedNodes: nodes.length,
    displayedEdges: edges.length,
    ...extra,
  };
}

/** A `limit`-style query value as a whole number from 1 to `max`; `fallback` when absent or invalid. */
function clampLimit(raw: string | undefined, max: number, fallback = max): number {
  const value = parseInt(raw ?? "", 10);
  return Number.isFinite(value) ? Math.min(Math.max(value, 1), max) : fallback;
}

function graphError(c: Context, error: unknown) {
  return c.json(
    {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    },
    500,
  );
}

// `view=files` (default): file nodes and the imports between them.
// `view=full`: every node type, capped for the canvas renderer.
app.get("/api/workspaces/:id/graph", async (c) => {
  const id = c.req.param("id");
  const workspace = getRegistryWorkspace(id);
  if (!workspace) return c.json(null);
  const view = c.req.query("view") === "full" ? "full" : "files";

  try {
    await ensureGraphReady(id);

    // ponytail: canvas-first ceiling; move to WebGL/streaming for larger full graphs.
    const maxNodes = clampLimit(c.req.query("limit"), 25000);
    const maxEdges = clampLimit(c.req.query("edgeLimit"), 75000);

    const result =
      view === "files"
        ? getWorkspaceFileGraph(workspace.rootPath, maxNodes, maxEdges)
        : getWorkspaceGraphOptimized(workspace.rootPath, maxNodes, maxEdges);

    return c.json(
      graphViewPayload(workspace, view, result.nodes, result.edges, {
        totalNodes: result.totalNodeCount,
        totalEdges: result.totalEdgeCount,
      }),
    );
  } catch (error) {
    return graphError(c, error);
  }
});

// Neighbourhood of one node: `node` is a node id, a file path, a symbol name or
// `path#symbol`; `depth` is 1 or 2 hops.
app.get("/api/workspaces/:id/graph/focus", async (c) => {
  const id = c.req.param("id");
  const workspace = getRegistryWorkspace(id);
  if (!workspace) return c.json(null);
  const node = (c.req.query("node") ?? "").trim();
  if (!node) return c.json({ error: "node is required." }, 400);
  const depth = c.req.query("depth") === "2" ? 2 : 1;
  const limit = clampLimit(c.req.query("limit"), 200, 50);

  try {
    await ensureGraphReady(id);
    const repo = createWorkspaceRepository(workspace.rootPath);
    const seeds = repo.findGraphNodes(node, limit).map((row) => String(row.id));
    const neighbourhood =
      seeds.length > 0 ? await repo.graphNeighbors(node, depth, limit) : { nodes: [], edges: [] };

    const nodes = neighbourhood.nodes.map((row) => ({
      id: String(row.id),
      label: String(row.label),
      type: String(row.type),
      refId: row.ref_id ? String(row.ref_id) : null,
      metadata:
        typeof row.metadata === "object" && row.metadata !== null
          ? (row.metadata as Record<string, unknown>)
          : {},
    }));
    const edges = neighbourhood.edges.map((row) => ({
      id: String(row.id),
      source: String(row.from_node_id),
      target: String(row.to_node_id),
      type: String(row.type),
      weight: Number(row.weight ?? 1),
    }));

    return c.json(
      graphViewPayload(
        workspace,
        "focus",
        nodes,
        edges,
        { totalNodes: nodes.length, totalEdges: edges.length },
        { focus: { query: node, depth, seedIds: seeds } },
      ),
    );
  } catch (error) {
    return graphError(c, error);
  }
});

// Query
app.post("/api/query", async (c) => {
  const body = await c.req.json<{ workspaceId?: string; query?: string }>();
  const workspaceId = (body.workspaceId ?? "").trim();
  const query = (body.query ?? "").trim();

  if (!workspaceId) {
    return c.json({
      answerContext: "",
      sources: [],
      graphNodes: [],
      graphEdges: [],
      error: "Workspace ID is required.",
    });
  }
  if (!query) {
    return c.json({
      answerContext: "",
      sources: [],
      graphNodes: [],
      graphEdges: [],
      error: "Query is required.",
    });
  }

  try {
    const registry = createRegistryRepository();
    const workspace = await registry.getWorkspace(workspaceId);
    await ensureGraphReady(workspaceId);

    const [result, neighborResults] = await Promise.all([
      codeQuery({ workspaceId, query, skipGraphExpand: true }),
      (async () => {
        if (!workspace) return [];
        const repo = createWorkspaceRepository(workspace.rootPath);
        // Paths lowered by `~` lines in .openezignore come last, as in the results.
        const ftsHits = sinkLowered(
          await repo.fullTextSearch(query, 10),
          loadRankRules(workspace.rootPath),
          (hit) => hit.path,
        ).slice(0, 3);
        const paths = [...new Set(ftsHits.map((h) => h.path))];
        return Promise.all(paths.map((p) => repo.graphNeighbors(p, 1)));
      })(),
    ]);

    const allGraphNodes: Array<{
      id: string;
      type: string;
      label: string;
      metadata: Record<string, unknown>;
    }> = [];
    const allGraphEdges: Array<{
      from_node_id: string;
      to_node_id: string;
      type: string;
    }> = [];
    const visitedNodeIds = new Set<string>();
    const edgeSet = new Set<string>();

    for (const neighbors of neighborResults) {
      for (const node of neighbors.nodes) {
        const nodeId = String(node.id);
        if (!visitedNodeIds.has(nodeId)) {
          visitedNodeIds.add(nodeId);
          allGraphNodes.push({
            id: nodeId,
            type: String(node.type),
            label: String(node.label),
            metadata:
              typeof node.metadata === "object" && node.metadata !== null
                ? (node.metadata as Record<string, unknown>)
                : {},
          });
        }
      }
      for (const edge of neighbors.edges) {
        const key = `${edge.from_node_id}:${edge.to_node_id}:${edge.type}`;
        if (!edgeSet.has(key)) {
          edgeSet.add(key);
          allGraphEdges.push({
            from_node_id: String(edge.from_node_id),
            to_node_id: String(edge.to_node_id),
            type: String(edge.type),
          });
        }
      }
    }

    return c.json({
      ...result,
      graphNodes: allGraphNodes,
      graphEdges: allGraphEdges,
      error: null,
    });
  } catch (error) {
    return c.json({
      answerContext: "",
      sources: [],
      graphNodes: [],
      graphEdges: [],
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

app.get("/api/settings/embedding", async (c) => {
  try {
    const { getEmbeddingConfig, LOCAL_EMBEDDING_MODELS } = await import("@openez-graph/core");
    const config = await getEmbeddingConfig();
    const registry = createRegistryRepository();
    const dbSettings = await registry.getAllSettings();
    return c.json({
      provider: config.provider,
      openaiApiKey: config.openaiApiKey ? "****" : "",
      openaiBaseUrl: config.openaiBaseUrl ?? "",
      openaiModel: config.openaiModel,
      ollamaBaseUrl: config.ollamaBaseUrl,
      ollamaModel: config.ollamaModel,
      localModel: config.localModel,
      localModels: Object.keys(LOCAL_EMBEDDING_MODELS),
      dbOverrides: Object.keys(dbSettings).filter((k) => k.startsWith("embedding.")),
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.put("/api/settings/embedding", async (c) => {
  try {
    const body = await c.req.json();
    const VALID_KEYS: Record<string, boolean> = {
      "embedding.provider": true,
      "embedding.openai_api_key": true,
      "embedding.openai_base_url": true,
      "embedding.openai_model": true,
      "embedding.ollama_base_url": true,
      "embedding.ollama_model": true,
      "embedding.local_model": true,
    };
    const VALID_PROVIDERS = new Set(["none", "openai", "ollama", "local"]);
    const registry = createRegistryRepository();
    const updated: string[] = [];
    for (const [key, value] of Object.entries(body)) {
      if (!VALID_KEYS[key]) continue;
      if (typeof value !== "string") continue;
      if (value.trim() === "") {
        await registry.deleteSetting(key);
        updated.push(key);
        continue;
      }
      if (key === "embedding.provider" && !VALID_PROVIDERS.has(value.trim())) {
        return c.json(
          {
            error: `Invalid embedding provider '${value}'. Must be one of: none, openai, ollama, local.`,
          },
          400,
        );
      }
      if (
        key === "embedding.local_model" &&
        !Object.prototype.hasOwnProperty.call(LOCAL_EMBEDDING_MODELS, value.trim())
      ) {
        return c.json(
          {
            error: `Unsupported local embedding model '${value}'. Must be one of: ${Object.keys(LOCAL_EMBEDDING_MODELS).join(", ")}.`,
          },
          400,
        );
      }
      await registry.setSetting(key, key === "embedding.local_model" ? value.trim() : value);
      updated.push(key);
    }
    return c.json({ ok: true, updated });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.get("/api/settings/env", (c) => {
  return c.json({
    EMBEDDING_PROVIDER: process.env.EMBEDDING_PROVIDER ?? "none",
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL ?? undefined,
    OPENAI_EMBEDDING_MODEL: process.env.OPENAI_EMBEDDING_MODEL ?? "text-embedding-3-small",
    OLLAMA_EMBEDDING_MODEL: process.env.OLLAMA_EMBEDDING_MODEL ?? "bge-m3",
  });
});

// ── Memories ──

function resolveActiveWorkspace() {
  const all = listRegistryWorkspaces();
  if (all.length === 0) return null;
  // Prefer the first workspace whose rootPath can actually hold a workspace db
  return all.find((w) => isUsableWorkspaceRoot(w.rootPath)) ?? all[0];
}

app.get("/api/memories", (c) => {
  try {
    const q = c.req.query("q") ?? "";
    const limit = Number(c.req.query("limit") ?? 50);
    const offset = Number(c.req.query("offset") ?? 0);
    const ws = resolveActiveWorkspace();
    if (!ws) return c.json({ items: [], totalCount: 0 });
    if (q.trim()) {
      const items = searchWorkspaceMemories(ws.rootPath, q, limit);
      return c.json({ items, totalCount: items.length });
    }
    const items = listWorkspaceMemories(ws.rootPath, limit, offset);
    const totalCount = countWorkspaceMemories(ws.rootPath);
    return c.json({ items, totalCount });
  } catch (err) {
    console.error("Memories list error:", err);
    return c.json({ items: [], totalCount: 0 });
  }
});

app.get("/api/memories/:id", (c) => {
  try {
    const id = c.req.param("id");
    const ws = resolveActiveWorkspace();
    if (!ws) return c.json({ ok: false, error: "No workspace" }, 404);
    const memory = getWorkspaceMemory(ws.rootPath, id);
    if (!memory) return c.json({ ok: false, error: "Memory not found" }, 404);
    return c.json({ ok: true, data: memory });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.post("/api/memories", async (c) => {
  try {
    const body = await c.req.json<{
      title?: string;
      content?: string;
      tags?: string[];
      source?: string;
      supersedesId?: string;
    }>();
    if (!body.title?.trim()) return c.json({ ok: false, error: "title is required" }, 400);
    if (!body.content?.trim()) return c.json({ ok: false, error: "content is required" }, 400);
    if (
      body.tags !== undefined &&
      !(Array.isArray(body.tags) && body.tags.every((tag) => typeof tag === "string"))
    ) {
      return c.json({ ok: false, error: "tags must be a list of strings" }, 400);
    }
    // Same limits as the memory_write MCP tool; the note is stored trimmed.
    let note: ReturnType<typeof normalizeMemoryInput>;
    try {
      note = normalizeMemoryInput({ title: body.title, content: body.content, tags: body.tags });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const ws = resolveActiveWorkspace();
    if (!ws) return c.json({ ok: false, error: "No workspace registered" }, 400);
    const id = insertWorkspaceMemory({
      rootPath: ws.rootPath,
      title: note.title,
      content: note.content,
      tags: note.tags,
      source: body.source ?? "user",
      supersedesId: body.supersedesId,
    });
    const memory = getWorkspaceMemory(ws.rootPath, id);
    return c.json({ ok: true, data: memory });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.delete("/api/memories/:id", (c) => {
  try {
    const id = c.req.param("id");
    const ws = resolveActiveWorkspace();
    if (!ws) return c.json({ ok: false, error: "No workspace" }, 404);
    const deleted = deleteWorkspaceMemory(ws.rootPath, id);
    if (!deleted) return c.json({ ok: false, error: "Memory not found" }, 404);
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// ── Metrics ──

function resolveMetricsWorkspace(c: Context) {
  const workspaceId = c.req.query("workspaceId");
  const all = listRegistryWorkspaces();
  if (workspaceId) {
    return all.find((w) => w.id === workspaceId) ?? null;
  }
  // Default: same logic as dashboard — first workspace with valid root path
  return resolveActiveWorkspace();
}

app.get("/api/metrics", (c) => {
  try {
    const ws = resolveMetricsWorkspace(c);
    if (!ws) {
      return c.json({ error: "Workspace not found" }, 404);
    }
    const metrics = getWorkspaceQueryMetrics(ws.rootPath, 10);
    return c.json({ ...metrics, workspaceId: ws.id, workspaceName: ws.name });
  } catch (error) {
    // A failed read is an error, not a workspace with no queries: the Benchmark page and the
    // overview show it instead of zeros that would read as "no savings".
    return c.json(
      {
        error: `Could not read query metrics: ${error instanceof Error ? error.message : String(error)}`,
      },
      500,
    );
  }
});

// ── Changelog ──

/**
 * The openez CHANGELOG.md: embedded in a standalone executable, next to the bundle in the npm
 * dist/ folder, or at the repository root when running from source. The current directory is not
 * searched, since the dashboard would then show the user's own project's changelog.
 */
export function findChangelogPath(): string | null {
  const embedded = getEmbeddedFile("CHANGELOG.md");
  if (embedded) return embedded;
  const candidates = [
    path.resolve(serverDir, "CHANGELOG.md"),
    path.resolve(serverDir, "..", "CHANGELOG.md"),
    path.resolve(serverDir, "..", "..", "..", "CHANGELOG.md"),
    path.resolve(serverDir, "..", "..", "..", "..", "CHANGELOG.md"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

app.get("/api/changelog", (c) => {
  try {
    const filePath = findChangelogPath();
    if (!filePath) return c.json({ content: "" }, 404);
    const content = readFileSync(filePath, "utf-8");
    return c.json({ content });
  } catch {
    return c.json({ content: "" }, 500);
  }
});

// ── Static frontend serving ──

function resolveWebDist(): string | null {
  // When running from source (monorepo)
  const sourceDist = path.resolve(serverDir, "..", "dist");
  if (existsSync(path.join(sourceDist, "index.html"))) return sourceDist;

  // When running from CLI bundle (dist/web copied alongside)
  if (process.env.OPENEZ_CLI_BUNDLE === "true" && process.argv[1]) {
    const cliDist = path.resolve(path.dirname(realpathSync(process.argv[1])), "web");
    if (existsSync(path.join(cliDist, "index.html"))) return cliDist;
  }

  return null;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** Dashboard files embedded in a standalone executable, keyed by URL path ("/assets/x.js"). */
function embeddedWebFiles(): Map<string, string> | null {
  const files = getEmbeddedAssets()?.files;
  if (!files) return null;
  const web = new Map<string, string>();
  for (const [name, file] of Object.entries(files)) {
    if (name.startsWith("web/")) web.set(name.slice("web".length), file);
  }
  return web.has("/index.html") ? web : null;
}

/** Adds the per-process API token to the dashboard page so its fetches can send it back. */
export function injectWebToken(html: string): string {
  const meta = `<meta name="openez-token" content="${WEB_TOKEN}" />`;
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${meta}</head>`) : meta + html;
}

/** index.html carries the token, so it must never be cached across server restarts. */
const serveIndexHtml = (c: Context, html: string) =>
  c.body(injectWebToken(html), 200, {
    "Content-Type": CONTENT_TYPES[".html"]!,
    "Cache-Control": "no-store",
  });

export interface WebServerOptions {
  /** Port the server listens on; the Host header must name it. Defaults to API_PORT or 11368. */
  port?: number;
  /** Also accept requests from the Vite dev server on port 5173. Defaults to OPENEZ_WEB_DEV=1. */
  dev?: boolean;
  /**
   * Says whether a newer openez is out, for the notice in the sidebar. The CLI passes its
   * once-a-day check; without it (dev server) the dashboard shows no notice.
   */
  updateNotice?: () => Promise<UpdateNotice | null>;
}

/** A newer release and the command that installs it, as the dashboard shows them. */
export interface UpdateNotice {
  current: string;
  latest: string;
  command: string;
}

export function createWebServer(options: WebServerOptions = {}) {
  const serverPort = options.port ?? Number(process.env.API_PORT ?? DEFAULT_PORT);
  const devMode = options.dev ?? process.env.OPENEZ_WEB_DEV === "1";

  // A fresh app per call: Hono cannot add routes once it has served a request, and the static
  // routes below depend on how this process was started. The security checks go first so they
  // run before every route, the shared API routes included.
  const server = new Hono();
  useSecurityChecks(server, serverPort, devMode);
  const updateNotice = options.updateNotice;
  server.get("/api/update", async (c) => {
    let notice: UpdateNotice | null = null;
    try {
      notice = updateNotice ? await updateNotice() : null;
    } catch {
      notice = null;
    }
    return c.json({ notice });
  });
  server.route("/", app);

  const embedded = embeddedWebFiles();
  if (embedded) {
    server.get("*", (c) => {
      const requestPath = c.req.path;
      if (requestPath.startsWith("/api/")) return c.notFound();
      // Unknown paths are client-side routes: answer with index.html.
      const indexFile = embedded.get("/index.html")!;
      const file = embedded.get(requestPath) ?? indexFile;
      if (file === indexFile) return serveIndexHtml(c, readFileSync(file, "utf-8"));
      const type =
        CONTENT_TYPES[path.extname(file).toLowerCase()] ??
        CONTENT_TYPES[path.extname(requestPath).toLowerCase()] ??
        "application/octet-stream";
      return c.body(readFileSync(file), 200, { "Content-Type": type });
    });
    return server;
  }

  const webDist = resolveWebDist();

  if (webDist) {
    const indexPath = path.join(webDist, "index.html");
    const index = (c: Context) => serveIndexHtml(c, readFileSync(indexPath, "utf-8"));
    // serveStatic would answer "/" and "/index.html" with the file as-is, without the token.
    server.get("/", index);
    server.get("/index.html", index);
    server.use("/*", serveStatic({ root: webDist, rewriteRequestPath: (p) => p }));
    // SPA fallback — serve index.html for non-API routes
    server.get("*", (c) => (c.req.path.startsWith("/api/") ? c.notFound() : index(c)));
  }

  return server;
}
