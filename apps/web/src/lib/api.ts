const API_BASE = "/api";

/** Per-process token the server injects into index.html; every /api request must send it back. */
function pageToken(): string {
  return document.querySelector<HTMLMetaElement>('meta[name="openez-token"]')?.content ?? "";
}

/** fetch() for an /api path that carries the dashboard token. */
export function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("X-Openez-Token", pageToken());
  return fetch(`${API_BASE}${path}`, { ...init, headers });
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await apiFetch(path, { ...init, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `API error: ${res.status}`);
  }
  return res.json();
}

export interface WorkspaceListItem {
  id: string;
  name: string;
  rootPath: string;
  includeGlobs: string[];
  excludeGlobs: string[];
  status: string;
  indexingStatus: string;
  graphStatus: string;
  lastIndexedAt: string | null;
  lastGraphBuiltAt: string | null;
  documentCount: number;
  chunkCount: number;
  nodeCount: number;
  edgeCount: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  pinnedAt: string | null;
  latestIndexRun: RunRow | null;
  latestGraphRun: RunRow | null;
}

export interface WorkspaceDetail extends WorkspaceListItem {
  recentIndexRuns: RunRow[];
  recentGraphRuns: RunRow[];
}

export interface RunRow {
  id: string;
  mode: string;
  status: string;
  filesScanned: number;
  filesUpdated: number;
  chunksWritten: number;
  embeddingsWritten: number;
  nodesCreated: number;
  edgesCreated: number;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface DocumentRow {
  id: string;
  path: string;
  kind: string;
  language?: string;
  updatedAt?: string;
}

export interface MemoryRow {
  id: string;
  title: string;
  content: string;
  tags: string[];
  source: string;
  supersedesId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface QueryMetrics {
  metricMethod: "selected-full-files-minus-serialized-response";
  totalQueries: number;
  totalTokensReturned: number;
  totalTokensSaved: number;
  totalFilesScanned: number;
  avgTokensPerQuery: number;
  workspaceId: string | null;
  /** Name of the workspace the numbers belong to. */
  workspaceName?: string;
  recentQueries: Array<{
    id: string;
    query: string;
    mode: string;
    resultCount: number;
    tokensReturned: number;
    tokensSaved: number;
    filesScanned: number;
    createdAt: string;
  }>;
}

export interface DashboardSnapshot {
  workspace: { id: string; name: string; root: string };
  stats: {
    documents: number;
    chunks: number;
    graphNodes: number;
    graphEdges: number;
    memories: number;
  };
  recentRuns: RunRow[];
  recentDocuments: DocumentRow[];
  recentMemories: Array<{ id: string; title: string; source: string }>;
  databaseAvailable: boolean;
}

export interface GraphNodeData {
  id: string;
  label: string;
  type: string;
  degree: number;
  metadata: Record<string, unknown>;
  path?: string;
  startLine?: number;
  endLine?: number;
  refId?: string | null;
}

export interface GraphEdgeData {
  id: string;
  source: string;
  target: string;
  type: string;
  weight: number;
}

export type WorkspaceGraphView = "files" | "full";

export interface WorkspaceGraphData {
  workspaceId: string;
  workspaceName: string;
  view: WorkspaceGraphView | "focus";
  nodes: GraphNodeData[];
  edges: GraphEdgeData[];
  nodeTypes: string[];
  edgeTypes: string[];
  totalNodes: number;
  totalEdges: number;
  displayedNodes: number;
  displayedEdges: number;
  /** Set on a focus view: what was asked for and the node ids it matched. */
  focus?: { query: string; depth: number; seedIds: string[] };
}

export interface QueryResult {
  answerContext: string;
  sources: Array<{
    path: string;
    startLine?: number;
    endLine?: number;
    score: number;
    reason: string;
  }>;
  graphNodes: Array<{ id: string; type: string; label: string; metadata: Record<string, unknown> }>;
  graphEdges: Array<{ from_node_id: string; to_node_id: string; type: string }>;
  error: string | null;
}

export interface IndexWorkspaceResult {
  workspaceId: string;
  filesScanned: number;
  filesUpdated: number;
  chunksWritten: number;
  embeddingsWritten: number;
  status: "completed";
}

export interface EmbeddingConfigResponse {
  provider: string;
  openaiApiKey: string;
  openaiBaseUrl: string;
  openaiModel: string;
  ollamaBaseUrl: string;
  ollamaModel: string;
  localModel: string;
  localModels: string[];
  dbOverrides: string[];
}

/** A newer openez release and the command that installs it (GET /api/update). */
export interface UpdateNotice {
  current: string;
  latest: string;
  command: string;
}

export const api = {
  getUpdateNotice: () => request<{ notice: UpdateNotice | null }>("/update"),
  getDashboard: () => request<DashboardSnapshot>("/dashboard"),
  listWorkspaces: () => request<{ ok: boolean; data: WorkspaceListItem[] }>("/workspaces"),
  getWorkspace: (id: string) =>
    request<{ ok: boolean; data: WorkspaceDetail | null }>(`/workspaces/${id}`),
  createWorkspace: (input: {
    name: string;
    rootPath: string;
    includeGlobs?: string[];
    excludeGlobs?: string[];
  }) =>
    request<{ success: boolean; workspace?: WorkspaceListItem; error?: string }>("/workspaces", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteWorkspace: (id: string) =>
    request<{
      success: boolean;
      error?: string;
      report?: {
        workspaceId: string;
        rootPath: string;
        unregistered: boolean;
        dataDirRemoved: boolean;
        dataDirPath: string;
        warnings: string[];
      };
    }>(`/workspaces/${id}`, { method: "DELETE" }),
  pinWorkspace: (id: string, pinned: boolean) =>
    request<{ success: boolean; error?: string }>(`/workspaces/${id}/pin`, {
      method: "PATCH",
      body: JSON.stringify({ pinned }),
    }),
  getWorkspaceGraph: (id: string, view: WorkspaceGraphView = "files") =>
    request<WorkspaceGraphData>(`/workspaces/${id}/graph?view=${view}`),
  getWorkspaceGraphFocus: (id: string, node: string, depth: 1 | 2 = 1) =>
    request<WorkspaceGraphData>(
      `/workspaces/${id}/graph/focus?${new URLSearchParams({ node, depth: String(depth) })}`,
    ),
  getDocuments: (params: { limit?: number; offset?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.offset) qs.set("offset", String(params.offset));
    return request<{ items: DocumentRow[]; totalCount: number }>(`/documents?${qs}`);
  },
  runQuery: (input: { workspaceId: string; query: string }) =>
    request<QueryResult>("/query", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  startIndexRun: (workspaceId: string, mode?: string) =>
    request<IndexWorkspaceResult>(`/workspaces/${workspaceId}/index`, {
      method: "POST",
      body: JSON.stringify({ mode: mode ?? "incremental" }),
    }),
  getIndexStatus: (workspaceId: string) =>
    request<{ status: string } | null>(`/workspaces/${workspaceId}/index`),
  validatePath: (rootPath: string) =>
    request<{ valid: boolean; error?: string }>("/validate-path", {
      method: "POST",
      body: JSON.stringify({ rootPath }),
    }),
  getChangelog: () => request<{ content: string }>("/changelog"),
  getMemories: (params: { q?: string; limit?: number; offset?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set("q", params.q);
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.offset) qs.set("offset", String(params.offset));
    return request<{ items: MemoryRow[]; totalCount: number }>(`/memories?${qs}`);
  },
  getMemory: (id: string) => request<{ ok: boolean; data: MemoryRow | null }>(`/memories/${id}`),
  createMemory: (input: {
    title: string;
    content: string;
    tags?: string[];
    source?: string;
    supersedesId?: string;
  }) =>
    request<{ ok: boolean; data: MemoryRow | null }>(`/memories`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteMemory: (id: string) => request<{ ok: boolean }>(`/memories/${id}`, { method: "DELETE" }),
  getMetrics: (workspaceId?: string) =>
    request<QueryMetrics>(
      workspaceId ? `/metrics?workspaceId=${encodeURIComponent(workspaceId)}` : "/metrics",
    ),
  getEmbeddingConfig: () => request<EmbeddingConfigResponse>("/settings/embedding"),
  updateEmbeddingConfig: (
    input: Partial<{
      "embedding.provider": string;
      "embedding.openai_api_key": string;
      "embedding.openai_base_url": string;
      "embedding.openai_model": string;
      "embedding.ollama_base_url": string;
      "embedding.ollama_model": string;
      "embedding.local_model": string;
    }>,
  ) =>
    request<{ ok: boolean; updated: string[] }>("/settings/embedding", {
      method: "PUT",
      body: JSON.stringify(input),
    }),
};
