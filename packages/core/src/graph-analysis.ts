import { execFileSync } from "node:child_process";
import path from "node:path";

import { createRegistryRepository, createWorkspaceRepository } from "@openez-graph/db";

import {
  analyzeDiffContext,
  parseGitDiffHunks,
  type BlobParser,
  type ChangedHunkRange,
} from "./diff-context";
import { resolveMaxFileBytes } from "./file-size-limits";
import { findCallLine, isTestPath, MODULE_CALLER_LABEL, shortName } from "./graph";
import { createSourceReader } from "./source-lines";

// ── Multi-hop graph queries: impact of a change, the tests it reaches, and
// the call path between two symbols. All three walk `graph_edges` one layer
// at a time (one query per layer and batch), so the cost follows the number
// of nodes reached, not the size of the graph.

type WorkspaceRepo = ReturnType<typeof createWorkspaceRepository>;

/** A symbol, or a file's top-level code (`scope: "module"`), in a result. */
export interface GraphNodeRef {
  label: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  kind?: string;
  scope?: "module" | "file";
}

/** Edge types followed by default: calls, plus inheritance, since a subtype
 *  of a changed type is affected as much as a caller is. */
export const IMPACT_EDGE_TYPES = ["calls", "extends", "implements"] as const;
const ALLOWED_EDGE_TYPES = new Set(["calls", "extends", "implements", "imports", "mentions"]);

/** Hard cap on nodes one walk may visit, so a hub symbol cannot run away. */
const MAX_WALK_NODES = 20_000;
/** Most symbols one reference may seed (a common bare name matches many). */
const MAX_SEEDS_PER_REFERENCE = 20;
/** Routes kept into each node when rebuilding shortest paths; `totalPaths`
 *  counts paths through these only, so it is a lower bound past this. */
const MAX_PATH_PARENTS = 64;
const SQL_BATCH = 500;

interface LoadedNode {
  id: string;
  type: string;
  label: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  kind?: string;
}

function parseJson(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object") return value as Record<string, unknown>;
  try {
    return JSON.parse(String(value ?? "{}")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

/** Nodes by id with their file and line range (from the symbol's chunk). */
async function loadNodes(repo: WorkspaceRepo, ids: string[]): Promise<Map<string, LoadedNode>> {
  const result = new Map<string, LoadedNode>();
  const unique = [...new Set(ids)];
  for (let index = 0; index < unique.length; index += SQL_BATCH) {
    const batch = unique.slice(index, index + SQL_BATCH);
    const rows = await repo.queryRaw(
      `SELECT n.id, n.type, n.label, n.metadata, c.metadata AS chunk_metadata
         FROM graph_nodes n LEFT JOIN chunks c ON c.id = n.ref_id
        WHERE n.id IN (${placeholders(batch.length)})`,
      batch,
    );
    for (const row of rows) {
      const meta = parseJson(row.metadata);
      const chunkMeta = parseJson(row.chunk_metadata);
      const filePath = meta.filePath ?? meta.path;
      const startLine = chunkMeta.symbolStartLine ?? chunkMeta.startLine ?? meta.startLine;
      const endLine = chunkMeta.symbolEndLine ?? chunkMeta.endLine ?? meta.endLine;
      result.set(String(row.id), {
        id: String(row.id),
        type: String(row.type),
        label: String(row.label),
        ...(typeof filePath === "string" ? { path: filePath } : {}),
        ...(row.type === "symbol" && typeof startLine === "number" ? { startLine } : {}),
        ...(row.type === "symbol" && typeof endLine === "number" ? { endLine } : {}),
        ...(typeof meta.symbolType === "string" ? { kind: meta.symbolType } : {}),
      });
    }
  }
  return result;
}

/** A loaded node as it appears in a result. A file node reached through a
 *  call edge is that file's top-level code. */
function toRef(node: LoadedNode, fileAs: "module" | "file" = "module"): GraphNodeRef {
  if (node.type === "file") {
    const filePath = node.path ?? node.label;
    return fileAs === "module"
      ? { label: MODULE_CALLER_LABEL, path: filePath, scope: "module" }
      : { label: filePath, path: filePath, scope: "file" };
  }
  const ref: GraphNodeRef = { label: node.label };
  if (node.path) ref.path = node.path;
  if (node.startLine !== undefined) ref.startLine = node.startLine;
  if (node.endLine !== undefined && node.endLine !== node.startLine) ref.endLine = node.endLine;
  if (node.kind) ref.kind = node.kind;
  return ref;
}

/** `path#label` (or the path, for top-level code): a reference that the
 *  other tools accept to name this exact node again. */
function referenceOf(node: LoadedNode): string {
  if (node.type === "file") return node.path ?? node.label;
  return node.path ? `${node.path}#${node.label}` : node.label;
}

interface WalkVisit {
  depth: number;
  /** Nodes one layer closer to the seeds that lead here, with the edge type. */
  parents: Array<{ id: string; relation: string }>;
}

/**
 * Breadth-first walk over `edgeTypes` from `seeds`. `direction: "in"` walks
 * against the edges (from a callee to its callers), `"out"` along them. Each
 * node keeps its shortest depth and every parent at that depth (capped), so
 * shortest paths can be rebuilt. `stopAt` ends the walk after the layer that
 * first reaches one of those nodes.
 */
async function walkEdges(
  repo: WorkspaceRepo,
  seeds: string[],
  options: {
    direction: "in" | "out";
    edgeTypes: readonly string[];
    maxDepth: number;
    maxNodes?: number;
    maxParents?: number;
    stopAt?: Set<string>;
  },
): Promise<{ visits: Map<string, WalkVisit>; truncated: boolean; reachedDepth: number }> {
  const maxNodes = options.maxNodes ?? MAX_WALK_NODES;
  const maxParents = options.maxParents ?? 8;
  const visits = new Map<string, WalkVisit>();
  for (const seed of seeds) visits.set(seed, { depth: 0, parents: [] });
  const [matchColumn, nextColumn] =
    options.direction === "in" ? ["to_node_id", "from_node_id"] : ["from_node_id", "to_node_id"];
  let frontier = [...new Set(seeds)];
  let truncated = false;
  let reachedDepth = 0;
  if (options.stopAt && seeds.some((seed) => options.stopAt!.has(seed))) {
    return { visits, truncated, reachedDepth };
  }

  for (let depth = 1; depth <= options.maxDepth && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (let index = 0; index < frontier.length; index += SQL_BATCH) {
      const batch = frontier.slice(index, index + SQL_BATCH);
      const rows = await repo.queryRaw(
        `SELECT ${matchColumn} AS prev, ${nextColumn} AS next, type FROM graph_edges
          WHERE ${matchColumn} IN (${placeholders(batch.length)})
            AND type IN (${placeholders(options.edgeTypes.length)})
          ORDER BY rowid`,
        [...batch, ...options.edgeTypes],
      );
      for (const row of rows) {
        const nextId = String(row.next);
        const prevId = String(row.prev);
        const existing = visits.get(nextId);
        if (existing) {
          // Another shortest route into a node first reached in this layer.
          if (
            existing.depth === depth &&
            existing.parents.length < maxParents &&
            !existing.parents.some((parent) => parent.id === prevId)
          ) {
            existing.parents.push({ id: prevId, relation: String(row.type) });
          }
          continue;
        }
        if (visits.size >= maxNodes) {
          truncated = true;
          continue;
        }
        visits.set(nextId, { depth, parents: [{ id: prevId, relation: String(row.type) }] });
        next.push(nextId);
      }
    }
    if (next.length > 0) reachedDepth = depth;
    frontier = next;
    if (options.stopAt && next.some((id) => options.stopAt!.has(id))) break;
    if (truncated) break;
  }
  return { visits, truncated, reachedDepth };
}

function normalizeReference(reference: string, rootPath: string): string {
  let value = reference.trim();
  if (path.isAbsolute(value)) {
    const relative = path.relative(rootPath, value);
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) value = relative;
  }
  return value.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** A reference that named several symbols. All of them are seeds, up to
 *  `seeded`; when `seeded < matches` the rest were left out. */
export interface AmbiguousReference {
  reference: string;
  matches: number;
  seeded: number;
}

interface ResolvedSeeds {
  /** Node ids to start from. */
  ids: string[];
  /** Files named directly (their symbols and top-level code are seeds). */
  files: string[];
  ambiguous: AmbiguousReference[];
  unresolved: string[];
}

/** Symbols a list of references names: a symbol name, `Class.method`,
 *  `path#symbol`, `path:line`, or a file path (all symbols it defines plus
 *  its top-level code). A name shared by several symbols seeds all of them. */
async function resolveReferences(
  repo: WorkspaceRepo,
  rootPath: string,
  references: string[],
): Promise<ResolvedSeeds> {
  const ids = new Set<string>();
  const files = new Set<string>();
  const ambiguous: ResolvedSeeds["ambiguous"] = [];
  const unresolved: string[] = [];
  for (const raw of references) {
    const reference = normalizeReference(raw, rootPath);
    if (!reference) continue;
    const nodes = repo.findGraphNodes(reference, 200);
    const symbols = nodes.filter((node) => node.type === "symbol");
    if (symbols.length > 0) {
      const seeded = symbols.slice(0, MAX_SEEDS_PER_REFERENCE);
      for (const node of seeded) ids.add(String(node.id));
      if (symbols.length > 1) {
        ambiguous.push({ reference: raw, matches: symbols.length, seeded: seeded.length });
      }
      continue;
    }
    const fileNodes = nodes.filter((node) => node.type === "file");
    if (fileNodes.length === 0) {
      unresolved.push(raw);
      continue;
    }
    for (const fileNode of fileNodes) {
      ids.add(String(fileNode.id));
      files.add(String(fileNode.label));
      const defined = await repo.queryRaw(
        "SELECT to_node_id FROM graph_edges WHERE from_node_id = ? AND type = 'defines'",
        [String(fileNode.id)],
      );
      for (const row of defined) ids.add(String(row.to_node_id));
    }
  }
  return { ids: [...ids], files: [...files], ambiguous, unresolved };
}

interface DiffSeeds extends ResolvedSeeds {
  /** Changed files whose top-level code (outside every symbol) changed. */
  topLevelFiles: string[];
  changedFiles: string[];
  deletedSymbols: GraphNodeRef[];
  warnings: string[];
}

/** `git diff -U0` with the same scope as analyzeDiffContext (which has
 *  already validated the ref), or "" when git fails. */
function exactDiff(rootPath: string, options: { ref?: string; staged?: boolean }): string {
  const args = ["diff", "--no-color", "-U0", "--src-prefix=a/", "--dst-prefix=b/"];
  if (options.staged) args.push("--staged");
  else args.push(options.ref ?? "HEAD");
  try {
    return execFileSync("git", args, {
      cwd: rootPath,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return "";
  }
}

/** Seeds from the git diff: the symbols whose lines changed. Symbols that the
 *  diff deletes have no graph node any more, so they are listed, not walked. */
async function resolveDiffSeeds(
  repo: WorkspaceRepo,
  rootPath: string,
  options: { ref?: string; staged?: boolean; parseBlob?: BlobParser },
): Promise<DiffSeeds> {
  const report = await analyzeDiffContext(rootPath, {
    ref: options.ref,
    staged: options.staged,
    // Callers come from the walk below; the per-symbol lists are not needed.
    limit: 0,
    parseBlob: options.parseBlob,
  });
  // git diff's hunks include 3 context lines, so a symbol next to a change
  // would count as changed. The same diff without context gives the exact
  // lines; symbols are kept only where they overlap those.
  const exact = new Map(
    parseGitDiffHunks(exactDiff(rootPath, options)).map((file) => [file.filePath, file]),
  );
  const overlaps = (
    ranges: ChangedHunkRange[] | undefined,
    symbol: { startLine: number; endLine: number },
  ) =>
    !ranges ||
    ranges.some((range) => range.start <= symbol.endLine && range.end >= symbol.startLine);

  const ids = new Set<string>();
  const unresolved: string[] = [];
  const deletedSymbols: GraphNodeRef[] = [];
  const topLevelFiles: string[] = [];
  for (const file of report.files) {
    const exactFile = exact.get(file.filePath);
    const changedSymbols = file.affectedSymbols.filter((symbol) =>
      overlaps(exactFile?.ranges, symbol),
    );
    const names = new Set<string>(changedSymbols.map((symbol) => symbol.name));
    // A changed line that no changed symbol holds is top-level code:
    // constants, exports, imports or module-level statements.
    const outsideSymbols = (exactFile?.ranges ?? file.changedLineRanges).some(
      (range) =>
        !changedSymbols.some(
          (symbol) => symbol.startLine <= range.start && symbol.endLine >= range.end,
        ),
    );
    if (file.status !== "deleted" && outsideSymbols) topLevelFiles.push(file.filePath);
    for (const old of file.oldSymbols ?? []) {
      if (old.changeType === "modified" && overlaps(exactFile?.oldRanges, old)) {
        names.add(old.name);
      }
    }
    for (const deleted of file.deletedSymbols ?? []) {
      deletedSymbols.push({
        label: deleted.name,
        path: file.filePath,
        startLine: deleted.startLine,
        ...(deleted.endLine !== deleted.startLine ? { endLine: deleted.endLine } : {}),
      });
    }
    if (names.size === 0) continue;
    const list = [...names];
    const rows = await repo.queryRaw(
      `SELECT id, label FROM graph_nodes
        WHERE type = 'symbol' AND json_extract(metadata, '$.filePath') = ?
          AND label IN (${placeholders(list.length)})`,
      [file.filePath, ...list],
    );
    const found = new Set(rows.map((row) => String(row.label)));
    for (const row of rows) ids.add(String(row.id));
    for (const name of list) if (!found.has(name)) unresolved.push(`${file.filePath}#${name}`);
  }
  const warnings = [...(report.warnings ?? [])];
  if (deletedSymbols.length > 0) {
    warnings.push(
      "Deleted symbols have no node in the current graph, so their former callers are not traced. Search for their names to find leftover calls.",
    );
  }
  return {
    ids: [...ids],
    files: [],
    ambiguous: [],
    unresolved,
    changedFiles: report.files.map((file) => file.filePath),
    topLevelFiles,
    deletedSymbols,
    warnings,
  };
}

async function openWorkspace(workspaceId: string) {
  const registry = createRegistryRepository();
  const workspace = await registry.getWorkspace(workspaceId);
  if (!workspace) throw new Error(`Workspace '${workspaceId}' not found`);
  return { workspace, registry, repo: createWorkspaceRepository(workspace.rootPath) };
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function checkEdgeTypes(edgeTypes: string[] | undefined): string[] {
  if (!edgeTypes || edgeTypes.length === 0) return [...IMPACT_EDGE_TYPES];
  const unknown = edgeTypes.filter((type) => !ALLOWED_EDGE_TYPES.has(type));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown edge type: ${unknown.join(", ")}. Use ${[...ALLOWED_EDGE_TYPES].join(", ")}.`,
    );
  }
  return [...new Set(edgeTypes)];
}

/** Input shared by impact and affected tests: references, or a git diff. */
export interface ChangeTargetInput {
  workspaceId: string;
  /** Symbols or files: name, `Class.method`, `path#symbol`, `path:line`, file path. */
  targets?: string[];
  /** Use the symbols changed in the git diff (working tree vs HEAD by default). */
  diff?: boolean;
  ref?: string;
  staged?: boolean;
  /** Parses blobs so stale or staged files still map to symbols (see diff-context). */
  parseBlob?: BlobParser;
}

async function resolveChangeTargets(
  repo: WorkspaceRepo,
  rootPath: string,
  input: ChangeTargetInput,
): Promise<DiffSeeds & { mode: "targets" | "diff" }> {
  const targets = (input.targets ?? []).filter((target) => target.trim().length > 0);
  const useDiff = Boolean(input.diff || input.ref || input.staged);
  if (input.ref && input.staged) {
    throw new Error("Cannot combine a git ref with staged changes");
  }
  if (targets.length === 0 && !useDiff) {
    throw new Error("Pass at least one symbol or file, or use the git diff (diff, ref or staged).");
  }
  if (targets.length > 0 && useDiff) {
    throw new Error("Pass either symbols/files or a git diff, not both.");
  }
  if (useDiff) {
    return { mode: "diff", ...(await resolveDiffSeeds(repo, rootPath, input)) };
  }
  const resolved = await resolveReferences(repo, rootPath, targets);
  const warnings = resolved.ambiguous
    .filter((entry) => entry.seeded < entry.matches)
    .map(
      (entry) =>
        `'${entry.reference}' matches ${entry.matches} symbols; only the first ${entry.seeded} were used. Pass path#symbol to pick one.`,
    );
  return {
    mode: "targets",
    ...resolved,
    topLevelFiles: [],
    changedFiles: [],
    deletedSymbols: [],
    warnings,
  };
}

// ── Impact ──────────────────────────────────────────────────────────────

export interface ImpactEntry extends GraphNodeRef {
  /** Hops from the change: 1 = direct caller or subtype. */
  depth: number;
  /** The node one hop closer to the change (`path#symbol`, or a path for top-level code). */
  via: string;
  /** Edge from this node to `via`: calls, extends, implements, or imports
   *  (a file importing a changed file, one hop only). */
  relation: string;
  test?: true;
}

export interface CodeImpactResult {
  /** What the change is: the symbols named or changed in the diff. */
  changed: GraphNodeRef[];
  changedFiles?: string[];
  deletedSymbols?: GraphNodeRef[];
  ambiguous?: AmbiguousReference[];
  unresolved?: string[];
  depthLimit: number;
  /** Every affected node found, before `limit`. */
  totalAffected: number;
  byDepth: Array<{ depth: number; count: number }>;
  /** Closest first, then non-test before test code, then path. */
  affected: ImpactEntry[];
  /** Files holding affected code, closest first. */
  files: Array<{ path: string; symbols: number; minDepth: number; test?: true }>;
  /** True when `limit` cut `affected`/`files` or the walk hit its node cap. */
  truncated: boolean;
  warnings?: string[];
}

/**
 * What a change reaches: callers of the changed symbols, their callers, and
 * so on up to `depth` hops, plus subtypes of changed types. Each node is
 * listed once, at its shortest distance, with the node it was reached from.
 */
export async function codeImpact(
  input: ChangeTargetInput & { depth?: number; limit?: number; edgeTypes?: string[] },
): Promise<CodeImpactResult> {
  const { workspace, repo } = await openWorkspace(input.workspaceId);
  const depthLimit = clamp(input.depth, 3, 1, 10);
  const limit = clamp(input.limit, 100, 1, 1000);
  const edgeTypes = checkEdgeTypes(input.edgeTypes);
  const seeds = await resolveChangeTargets(repo, workspace.rootPath, input);

  const walk = await walkEdges(repo, seeds.ids, {
    direction: "in",
    edgeTypes,
    maxDepth: depthLimit,
    maxParents: 1,
  });
  const nodes = await loadNodes(repo, [...walk.visits.keys()]);
  const seedSet = new Set(seeds.ids);

  const entries: ImpactEntry[] = [];
  for (const [id, visit] of walk.visits) {
    if (seedSet.has(id)) continue;
    const node = nodes.get(id);
    const parent = visit.parents[0];
    const parentNode = parent ? nodes.get(parent.id) : undefined;
    if (!node || !parent || !parentNode) continue;
    const entry: ImpactEntry = {
      ...toRef(node),
      depth: visit.depth,
      via: referenceOf(parentNode),
      relation: parent.relation,
    };
    if (entry.path && isTestPath(entry.path)) entry.test = true;
    entries.push(entry);
  }
  // A file named directly, or one whose top-level code changed, also affects
  // the files that import it (one hop: an import is not a call chain).
  const importedFiles = [...new Set([...seeds.files, ...seeds.topLevelFiles])];
  for (let index = 0; index < importedFiles.length; index += SQL_BATCH) {
    const batch = importedFiles.slice(index, index + SQL_BATCH);
    const rows = await repo.queryRaw(
      `SELECT importer.id AS id, importer.label AS importer, target.label AS target
         FROM graph_edges e
         JOIN graph_nodes importer ON importer.id = e.from_node_id
         JOIN graph_nodes target ON target.id = e.to_node_id
        WHERE e.type = 'imports' AND target.type = 'file'
          AND target.label IN (${placeholders(batch.length)})
        ORDER BY importer.label`,
      batch,
    );
    for (const row of rows) {
      const id = String(row.id);
      if (walk.visits.has(id) || seedSet.has(id)) continue;
      walk.visits.set(id, { depth: 1, parents: [] });
      const importer = String(row.importer);
      const entry: ImpactEntry = {
        label: importer,
        path: importer,
        scope: "file",
        depth: 1,
        via: String(row.target),
        relation: "imports",
      };
      if (isTestPath(importer)) entry.test = true;
      entries.push(entry);
    }
  }
  if (seeds.topLevelFiles.length > 0) {
    const fileNodes = await repo.queryRaw(
      `SELECT id FROM graph_nodes WHERE type = 'file'
          AND label IN (${placeholders(seeds.topLevelFiles.length)})`,
      seeds.topLevelFiles,
    );
    for (const row of fileNodes) {
      const id = String(row.id);
      if (!nodes.has(id)) {
        const loaded = await loadNodes(repo, [id]);
        const node = loaded.get(id);
        if (node) nodes.set(id, node);
      }
      if (!seeds.ids.includes(id)) seeds.ids.push(id);
    }
  }

  entries.sort(
    (a, b) =>
      a.depth - b.depth ||
      Number(Boolean(a.test)) - Number(Boolean(b.test)) ||
      (a.path ?? "").localeCompare(b.path ?? "") ||
      (a.startLine ?? 0) - (b.startLine ?? 0) ||
      a.label.localeCompare(b.label),
  );

  const byDepthMap = new Map<number, number>();
  const fileMap = new Map<string, { path: string; symbols: number; minDepth: number }>();
  for (const entry of entries) {
    byDepthMap.set(entry.depth, (byDepthMap.get(entry.depth) ?? 0) + 1);
    if (!entry.path) continue;
    const file = fileMap.get(entry.path);
    if (file) {
      file.symbols += 1;
      file.minDepth = Math.min(file.minDepth, entry.depth);
    } else fileMap.set(entry.path, { path: entry.path, symbols: 1, minDepth: entry.depth });
  }
  const files: CodeImpactResult["files"] = [...fileMap.values()]
    .map((file): CodeImpactResult["files"][number] =>
      isTestPath(file.path) ? { ...file, test: true } : file,
    )
    .sort(
      (a, b) =>
        a.minDepth - b.minDepth ||
        Number(Boolean(a.test)) - Number(Boolean(b.test)) ||
        b.symbols - a.symbols ||
        a.path.localeCompare(b.path),
    );

  const changed = seeds.ids
    .map((id) => nodes.get(id))
    .filter((node): node is LoadedNode => Boolean(node))
    .map((node) => toRef(node, "file"));

  const result: CodeImpactResult = {
    changed,
    depthLimit,
    totalAffected: entries.length,
    byDepth: [...byDepthMap].map(([depth, count]) => ({ depth, count })),
    affected: entries.slice(0, limit),
    files: files.slice(0, limit),
    truncated:
      walk.truncated ||
      entries.length > limit ||
      files.length > limit ||
      seeds.ambiguous.some((entry) => entry.seeded < entry.matches),
  };
  if (seeds.mode === "diff") result.changedFiles = seeds.changedFiles;
  if (seeds.deletedSymbols.length > 0) result.deletedSymbols = seeds.deletedSymbols;
  if (seeds.ambiguous.length > 0) result.ambiguous = seeds.ambiguous;
  if (seeds.unresolved.length > 0) result.unresolved = seeds.unresolved;
  const warnings = [...seeds.warnings];
  if (walk.truncated) {
    warnings.push(
      `The walk stopped after ${MAX_WALK_NODES} nodes; lower depth or name a narrower symbol.`,
    );
  }
  if (warnings.length > 0) result.warnings = warnings;
  return result;
}

// ── Affected tests ──────────────────────────────────────────────────────

export interface AffectedTestFile {
  path: string;
  /** changed: the test file is itself part of the change; calls: test code
   *  reaches the change through calls; imports: the test file imports a
   *  changed file but no call edge links them. */
  reason: "changed" | "calls" | "imports";
  /** Hops from the test code to the change (reason `calls`). */
  depth?: number;
  /** Test functions or methods in the file that reach the change. Top-level
   *  test code (`describe`/`it` callbacks) is the file itself. */
  cases?: Array<{ label: string; startLine?: number }>;
  /** One shortest route, from the test code to the changed symbol. */
  chain?: string[];
}

export interface AffectedTestsResult {
  changed: GraphNodeRef[];
  changedFiles?: string[];
  ambiguous?: AmbiguousReference[];
  unresolved?: string[];
  depthLimit: number;
  total: number;
  /** Changed test files first, then by distance, then importers. */
  tests: AffectedTestFile[];
  truncated: boolean;
  warnings?: string[];
}

/**
 * Test files that exercise a change: test code that reaches the changed
 * symbols through calls (up to `depth` hops), test files that import a
 * changed file directly (call edges miss dynamic dispatch), and test files
 * that are themselves part of the change.
 */
export async function affectedTests(
  input: ChangeTargetInput & {
    depth?: number;
    limit?: number;
    /** Include test files that import a changed file (default true). */
    imports?: boolean;
  },
): Promise<AffectedTestsResult> {
  const { workspace, repo } = await openWorkspace(input.workspaceId);
  const depthLimit = clamp(input.depth, 8, 1, 20);
  const limit = clamp(input.limit, 200, 1, 1000);
  const seeds = await resolveChangeTargets(repo, workspace.rootPath, input);

  const walk = await walkEdges(repo, seeds.ids, {
    direction: "in",
    edgeTypes: IMPACT_EDGE_TYPES,
    maxDepth: depthLimit,
    maxParents: 1,
  });
  const nodes = await loadNodes(repo, [...walk.visits.keys()]);
  const seedSet = new Set(seeds.ids);

  const byFile = new Map<string, AffectedTestFile>();
  const add = (file: AffectedTestFile) => {
    if (!byFile.has(file.path)) byFile.set(file.path, file);
  };

  // Test files that are part of the change.
  const changedPaths = new Set<string>([...seeds.changedFiles, ...seeds.files]);
  for (const id of seeds.ids) {
    const filePath = nodes.get(id)?.path;
    if (filePath) changedPaths.add(filePath);
  }
  for (const filePath of [...changedPaths].sort()) {
    if (isTestPath(filePath)) add({ path: filePath, reason: "changed" });
  }

  // Test code that reaches the change through calls.
  const chainFrom = (id: string): string[] => {
    const chain: string[] = [];
    let current: string | undefined = id;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const node = nodes.get(current);
      if (node) chain.push(referenceOf(node));
      current = walk.visits.get(current)?.parents[0]?.id;
    }
    return chain;
  };
  const reached = [...walk.visits.entries()]
    .filter(([id]) => !seedSet.has(id))
    .map(([id, visit]) => ({ id, visit, node: nodes.get(id) }))
    .filter(
      (entry): entry is { id: string; visit: WalkVisit; node: LoadedNode } =>
        Boolean(entry.node?.path) && isTestPath(entry.node!.path!),
    )
    .sort((a, b) => a.visit.depth - b.visit.depth || a.node.path!.localeCompare(b.node.path!));
  for (const { id, visit, node } of reached) {
    const filePath = node.path!;
    let file = byFile.get(filePath);
    if (!file) {
      file = { path: filePath, reason: "calls", depth: visit.depth, chain: chainFrom(id) };
      byFile.set(filePath, file);
    }
    if (file.reason !== "calls") continue;
    if (node.type === "symbol") {
      file.cases ??= [];
      file.cases.push({
        label: node.label,
        ...(node.startLine !== undefined ? { startLine: node.startLine } : {}),
      });
    }
  }

  // Test files that import a changed (non-test) file directly.
  if (input.imports !== false) {
    const sourceFiles = [...changedPaths].filter((filePath) => !isTestPath(filePath));
    for (let index = 0; index < sourceFiles.length; index += SQL_BATCH) {
      const batch = sourceFiles.slice(index, index + SQL_BATCH);
      const rows = await repo.queryRaw(
        `SELECT DISTINCT importer.label AS path FROM graph_edges e
           JOIN graph_nodes importer ON importer.id = e.from_node_id
           JOIN graph_nodes target ON target.id = e.to_node_id
          WHERE e.type = 'imports' AND target.type = 'file'
            AND target.label IN (${placeholders(batch.length)})
          ORDER BY importer.label`,
        batch,
      );
      for (const row of rows) {
        const filePath = String(row.path);
        if (isTestPath(filePath)) add({ path: filePath, reason: "imports" });
      }
    }
  }

  const order = { changed: 0, calls: 1, imports: 2 } as const;
  const tests = [...byFile.values()].sort(
    (a, b) =>
      order[a.reason] - order[b.reason] ||
      (a.depth ?? 0) - (b.depth ?? 0) ||
      a.path.localeCompare(b.path),
  );
  for (const file of tests) {
    if (file.cases) file.cases.sort((a, b) => (a.startLine ?? 0) - (b.startLine ?? 0));
  }

  const result: AffectedTestsResult = {
    changed: seeds.ids
      .map((id) => nodes.get(id))
      .filter((node): node is LoadedNode => Boolean(node))
      .map((node) => toRef(node, "file")),
    depthLimit,
    total: tests.length,
    tests: tests.slice(0, limit),
    truncated:
      walk.truncated ||
      tests.length > limit ||
      seeds.ambiguous.some((entry) => entry.seeded < entry.matches),
  };
  if (seeds.mode === "diff") result.changedFiles = seeds.changedFiles;
  if (seeds.ambiguous.length > 0) result.ambiguous = seeds.ambiguous;
  if (seeds.unresolved.length > 0) result.unresolved = seeds.unresolved;
  const warnings = [...seeds.warnings];
  if (walk.truncated) warnings.push(`The walk stopped after ${MAX_WALK_NODES} nodes.`);
  if (warnings.length > 0) result.warnings = warnings;
  return result;
}

// ── Call path ───────────────────────────────────────────────────────────

export interface CallPathStep extends GraphNodeRef {
  /** Line in this step where it calls the next step, when found in the file. */
  callLine?: number;
  /** Edge from this step to the next: calls, extends or implements. */
  relation?: string;
}

export interface CallPathResult {
  from: GraphNodeRef[];
  to: GraphNodeRef[];
  found: boolean;
  /** Edges in each shortest path. */
  length?: number;
  /** Shortest paths, at most `limit`, each from a `from` symbol to a `to` symbol. */
  paths: CallPathStep[][];
  /** Shortest paths found before `limit`: a lower bound, since counting
   *  stops at 1000 and keeps at most 64 routes into each node. */
  totalPaths?: number;
  /** Set when no path leads from `from` to `to` but one leads back. */
  reverse?: { found: true; length: number };
  maxDepth: number;
  ambiguous?: AmbiguousReference[];
  unresolved?: string[];
  truncated: boolean;
  hint?: string;
}

/**
 * How `from` reaches `to`: the shortest directed paths over call edges
 * (`edgeTypes` to change that). A name shared by several symbols starts or
 * ends at any of them. When no path exists in that direction, the reverse
 * direction is checked so the answer can say that `to` reaches `from`.
 */
export async function callPath(input: {
  workspaceId: string;
  from: string;
  to: string;
  maxDepth?: number;
  limit?: number;
  edgeTypes?: string[];
}): Promise<CallPathResult> {
  const { workspace, registry, repo } = await openWorkspace(input.workspaceId);
  const maxDepth = clamp(input.maxDepth, 10, 1, 20);
  const limit = clamp(input.limit, 3, 1, 20);
  const edgeTypes = input.edgeTypes?.length ? checkEdgeTypes(input.edgeTypes) : ["calls"];
  const source = await resolveReferences(repo, workspace.rootPath, [input.from]);
  const target = await resolveReferences(repo, workspace.rootPath, [input.to]);
  const endpointNodes = await loadNodes(repo, [...source.ids, ...target.ids]);
  const describe = (ids: string[]) =>
    ids
      .map((id) => endpointNodes.get(id))
      .filter((node): node is LoadedNode => Boolean(node))
      .map((node) => toRef(node, "file"));

  const base: CallPathResult = {
    from: describe(source.ids),
    to: describe(target.ids),
    found: false,
    paths: [],
    maxDepth,
    truncated: false,
  };
  const ambiguous = [...source.ambiguous, ...target.ambiguous];
  const unresolved = [...source.unresolved, ...target.unresolved];
  if (ambiguous.length > 0) base.ambiguous = ambiguous;
  if (unresolved.length > 0) {
    base.unresolved = unresolved;
    base.hint = "Check the names with code_query, or pass path#symbol.";
    return base;
  }

  // A symbol that both references name (a file and a symbol it defines, or a
  // bare name that also matches a member) is not a 0-hop answer: walk from
  // the other starts to the other targets. Only when both name exactly the
  // same symbols is the answer 0 hops.
  const sourceSet = new Set(source.ids);
  const targetSet = new Set(target.ids);
  let sourceIds = source.ids;
  let targetIds = target.ids.filter((id) => !sourceSet.has(id));
  if (targetIds.length === 0) {
    const otherSources = source.ids.filter((id) => !targetSet.has(id));
    sourceIds = otherSources.length > 0 ? otherSources : source.ids;
    targetIds = target.ids;
  }
  const walk = await walkEdges(repo, sourceIds, {
    direction: "out",
    edgeTypes,
    maxDepth,
    maxParents: MAX_PATH_PARENTS,
    stopAt: new Set(targetIds),
  });
  base.truncated = walk.truncated;
  const reachedTargets = targetIds.filter((id) => walk.visits.has(id));
  if (reachedTargets.length === 0) {
    const back = await walkEdges(repo, targetIds, {
      direction: "out",
      edgeTypes,
      maxDepth,
      maxParents: 1,
      stopAt: new Set(sourceIds),
    });
    const backDepths = sourceIds
      .map((id) => back.visits.get(id)?.depth)
      .filter((depth): depth is number => depth !== undefined);
    if (backDepths.length > 0) {
      base.reverse = { found: true, length: Math.min(...backDepths) };
      base.hint = `No path from '${input.from}' to '${input.to}', but '${input.to}' reaches '${input.from}'. Swap them to see that path.`;
    } else if (walk.truncated || back.truncated) {
      base.truncated = true;
      base.hint = `The search stopped after ${MAX_WALK_NODES} nodes before finding a path, so a longer path may still exist. Lower maxDepth or name narrower symbols.`;
    } else {
      base.hint = `No path within ${maxDepth} hops. Calls through dynamic dispatch, callbacks or unresolved imports are not in the graph.`;
    }
    return base;
  }

  // Rebuild every shortest path (each node keeps its parents at the shortest
  // depth), from each reached target back to a source.
  const length = Math.min(...reachedTargets.map((id) => walk.visits.get(id)!.depth));
  const pathIds: string[][] = [];
  let totalPaths = 0;
  const backtrack = (id: string, suffix: string[]) => {
    if (totalPaths >= 1000) return;
    const visit = walk.visits.get(id)!;
    if (visit.depth === 0) {
      totalPaths += 1;
      if (pathIds.length < limit) pathIds.push([id, ...suffix]);
      return;
    }
    for (const parent of visit.parents) backtrack(parent.id, [id, ...suffix]);
  };
  for (const id of reachedTargets) {
    if (walk.visits.get(id)!.depth === length) backtrack(id, []);
  }

  const allIds = pathIds.flat();
  const pathNodes = await loadNodes(repo, allIds);
  const readLines = createSourceReader(workspace.rootPath, await resolveMaxFileBytes(registry));
  const relationBetween = (fromId: string, toId: string): string | undefined =>
    walk.visits.get(toId)?.parents.find((parent) => parent.id === fromId)?.relation;

  base.found = true;
  base.length = length;
  base.totalPaths = totalPaths;
  base.paths = pathIds.map((steps) =>
    steps.map((id, index): CallPathStep => {
      const node = pathNodes.get(id)!;
      const ref: CallPathStep = toRef(node);
      const nextId = steps[index + 1];
      if (nextId) {
        const relation = relationBetween(id, nextId);
        if (relation) ref.relation = relation;
        const nextNode = pathNodes.get(nextId);
        if (relation === "calls" && nextNode && node.path && node.type === "symbol") {
          const line = findCallLine(
            readLines(node.path),
            shortName(nextNode.label),
            node.startLine,
            node.endLine,
          );
          if (line !== undefined) ref.callLine = line;
        }
      }
      return ref;
    }),
  );
  if (totalPaths > pathIds.length) base.truncated = true;
  return base;
}
