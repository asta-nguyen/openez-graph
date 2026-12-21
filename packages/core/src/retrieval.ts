import { getDefaultSettings } from "@openez-graph/config";
import { createRegistryRepository, createWorkspaceRepository, queryTerms } from "@openez-graph/db";

import { resolveMaxFileBytes } from "./file-size-limits";
import { embeddingStorageModel, formatEmbeddingInput, getEmbeddingProvider } from "./embeddings";
import type { EmbeddingProvider } from "./embeddings";
import { symbolCard } from "./graph";
import { loadRankRules, sinkLowered, type RankRules } from "./rank-rules";
import { reciprocalRankFusion } from "./rrf";
import {
  createSourceReader,
  fileChangedSinceIndex,
  formatStaleWarning,
  numberChunk,
} from "./source-lines";
import { countTokens } from "./tokenizer";
import type { CodeQueryResult, QuerySource } from "./types";

interface ChunkHit {
  id: string;
  path: string;
  content: string;
  score: number;
  heading: string | null;
  metadata: Record<string, unknown>;
}

function sourceFromChunk(chunk: ChunkHit, reason: string): QuerySource {
  const meta = chunk.metadata ?? {};
  const startLine = typeof meta.startLine === "number" ? meta.startLine : undefined;
  const endLine = typeof meta.endLine === "number" ? meta.endLine : undefined;

  return {
    path: chunk.path,
    startLine,
    endLine,
    score: chunk.score,
    reason,
  };
}

function formatContextBlock(
  chunk: ChunkHit,
  readLines?: (relativePath: string) => string[] | null,
): string {
  const meta = chunk.metadata ?? {};
  const startLine = typeof meta.startLine === "number" ? meta.startLine : "?";
  const endLine = typeof meta.endLine === "number" ? meta.endLine : "?";
  // Code is shown with line numbers when the file on disk still matches the
  // index, so an agent can cite or edit lines without reading the file.
  const numbered =
    readLines && typeof meta.startLine === "number" && isCodeFile(chunk.path)
      ? numberChunk(chunk.content, meta.startLine, readLines(chunk.path))
      : null;

  return `[source: ${chunk.path}:${startLine}-${endLine} | score: ${chunk.score.toFixed(3)}]\n${numbered ?? chunk.content}`;
}

// `name`, `Type.member`, `Type::member`, `path#name`, or `path:line` (the symbol at that line).
// Paths may use `\` (Windows); the graph lookup turns it into `/`.
const SYMBOL_REFERENCE = String.raw`([\w./\\@-]+\.[A-Za-z0-9+]+:\d+|(?:[\w./\\@-]+\.[A-Za-z0-9+]+#)?[A-Za-z_$][\w$]*(?:(?:::|\.)[A-Za-z_$][\w$]*)*)`;
const SYMBOL_QUERIES = [
  new RegExp(String.raw`^\`?${SYMBOL_REFERENCE}(?:\(\))?\`?\??$`),
  new RegExp(
    String.raw`^(?:what|who|which \w+) (?:calls|uses|invokes) ${SYMBOL_REFERENCE}\??$`,
    "i",
  ),
  new RegExp(
    String.raw`^(?:callers|callees|usages|uses|definition) of ${SYMBOL_REFERENCE}\??$`,
    "i",
  ),
  new RegExp(String.raw`^what does ${SYMBOL_REFERENCE} (?:call|use|invoke|do)\??$`, "i"),
  new RegExp(String.raw`^where is ${SYMBOL_REFERENCE} (?:defined|declared|used|called)\??$`, "i"),
  new RegExp(String.raw`^(?:who|what) uses ${SYMBOL_REFERENCE}\??$`, "i"),
  new RegExp(
    String.raw`^(?:what|who|which \w+) (?:extends|implements|inherits from|subclasses) ${SYMBOL_REFERENCE}\??$`,
    "i",
  ),
  new RegExp(
    String.raw`^(?:subclasses|subtypes|implementations|implementers) of ${SYMBOL_REFERENCE}\??$`,
    "i",
  ),
  new RegExp(String.raw`^what does ${SYMBOL_REFERENCE} (?:extend|implement|inherit from)\??$`, "i"),
];

/** The symbol a query asks about directly ("X", "path#X", "what calls X",
 *  "where is X defined"), or undefined for any other query. */
export function symbolReferenceFromQuery(query: string): string | undefined {
  return symbolQuery(query)?.reference;
}

/** `relation` is true when the query asks about callers, callees or usages
 *  rather than the symbol itself. */
function symbolQuery(query: string): { reference: string; relation: boolean } | undefined {
  const q = query.trim().replace(/\s+/g, " ");
  for (const pattern of SYMBOL_QUERIES) {
    const match = q.match(pattern);
    if (match?.[1]) {
      return {
        reference: match[1],
        relation: !/^(?:definition of|where is \S+ (?:defined|declared))|^[^\s]+$/i.test(q),
      };
    }
  }
  return undefined;
}

function overlaps(
  chunk: ChunkHit,
  definition: { path: string; startLine?: number; endLine?: number },
): boolean {
  if (chunk.path !== definition.path || !definition.startLine) return false;
  const meta = chunk.metadata ?? {};
  const start = typeof meta.startLine === "number" ? meta.startLine : undefined;
  const end = typeof meta.endLine === "number" ? meta.endLine : start;
  if (start === undefined || end === undefined) return false;
  return start <= (definition.endLine ?? definition.startLine) && end >= definition.startLine;
}

export function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length === 0 || left.length !== right.length) return 0;

  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }

  return leftNorm === 0 || rightNorm === 0 ? 0 : dot / Math.sqrt(leftNorm * rightNorm);
}

export function parseEmbedding(value: unknown): number[] {
  if (value instanceof Uint8Array) {
    return Array.from(new Float32Array(value.buffer, value.byteOffset, value.byteLength / 4));
  }
  if (value instanceof ArrayBuffer) {
    return Array.from(new Float32Array(value));
  }
  // Legacy JSON TEXT embeddings (pre-BLOB migration)
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "number") ? parsed : [];
  } catch {
    return [];
  }
}

const MIN_COSINE_SIMILARITY = 0.3;
const CODE_FILE_BOOST = 0.05;

// Source files of every parsed language (see codeExtensions and componentExtensions
// in the indexer).
const CODE_FILE =
  /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|py|go|rs|rb|rake|gemspec|cpp|cc|cxx|c\+\+|hpp|hh|hxx|h\+\+|h|C|c|cs|csx|java|zig|php|kt|kts|swift|dart|sql|vue|svelte|astro)$/;

function isCodeFile(path: string): boolean {
  return CODE_FILE.test(path);
}

export async function rankStoredEmbeddings(
  rootPath: string,
  provider: Pick<EmbeddingProvider, "provider" | "model">,
  queryEmbedding: number[],
  limit: number,
): Promise<ChunkHit[]> {
  if (queryEmbedding.length === 0) return [];

  const repo = createWorkspaceRepository(rootPath);

  // Skip vector search when the workspace has legacy TEXT embeddings.
  // They cannot be used with BLOB cosine search. Defer to FTS until the
  // user runs `openez reindex` to rebuild embeddings as BLOB.
  if (repo.hasLegacyEmbeddings()) {
    return [];
  }

  // BLOB cosine linear scan — the supported local vector search path.
  // Sufficient for local SQLite workspaces; no native extension required.
  const results = await repo.queryRaw(
    `SELECT
      chunks.id, chunks.content, chunks.heading, chunks.metadata,
      documents.path, embeddings.embedding
    FROM embeddings
    INNER JOIN chunks ON chunks.id = embeddings.chunk_id
    INNER JOIN documents ON documents.id = chunks.document_id
    WHERE embeddings.provider = ?
      AND embeddings.model = ?
      AND embeddings.dimensions = ?`,
    [provider.provider, embeddingStorageModel(provider), queryEmbedding.length],
  );

  const seenPaths = new Set<string>();
  return results
    .map((row) => {
      const path = String(row.path);
      const baseScore = cosineSimilarity(queryEmbedding, parseEmbedding(row.embedding));
      return {
        id: String(row.id),
        path,
        content: String(row.content),
        score: isCodeFile(path) ? baseScore + CODE_FILE_BOOST : baseScore,
        heading: row.heading ? String(row.heading) : null,
        metadata: safeParseJson(String(row.metadata ?? "{}"), {}),
      };
    })
    .filter((hit) => hit.score >= MIN_COSINE_SIMILARITY)
    .sort((left, right) => right.score - left.score)
    .filter((hit) => {
      if (seenPaths.has(hit.path)) return false;
      seenPaths.add(hit.path);
      return true;
    })
    .slice(0, limit);
}

async function vectorSearch(rootPath: string, query: string, limit: number): Promise<ChunkHit[]> {
  try {
    const provider = await getEmbeddingProvider();
    if (!provider) {
      console.error("[retrieval] vector search: disabled (no embedding provider)");
      return [];
    }

    console.error(`[retrieval] vector search: using ${provider.provider}/${provider.model}`);

    const repo = createWorkspaceRepository(rootPath);

    // Skip vector search entirely when the workspace has legacy TEXT
    // embeddings. They cannot be used with BLOB cosine search and calling
    // provider.embed would waste an API call before rankStoredEmbeddings
    // discards the results. Defer to FTS until `openez reindex` rebuilds
    // embeddings as BLOB.
    if (repo.hasLegacyEmbeddings()) {
      console.error("[retrieval] vector search: disabled (legacy TEXT embeddings)");
      return [];
    }

    // Preflight: skip the embedding API call when the workspace has no
    // vectors stored for the active provider/model. This avoids unnecessary
    // provider calls (and costs) for workspaces that haven't been embedded
    // yet or have legacy embeddings under a different model key.
    const stored = await repo.queryRaw(
      "SELECT 1 FROM embeddings WHERE provider = ? AND model = ? LIMIT 1",
      [provider.provider, embeddingStorageModel(provider)],
    );
    if (stored.length === 0) {
      console.error("[retrieval] vector search: disabled (no active-model vectors)");
      return [];
    }

    const [queryEmbedding] = await provider.embed([
      formatEmbeddingInput(provider, { content: query }, "query"),
    ]);
    const hits = await rankStoredEmbeddings(rootPath, provider, queryEmbedding ?? [], limit);
    console.error(`[retrieval] vector search: ${hits.length} hits`);
    return hits;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`Vector search failed (deferring to FTS): ${msg}`);
    return [];
  }
}

const DOCUMENT_PATH = /\.(?:md|mdx|markdown)$/i;
// A bare word that only names members (`Validate` -> `A::Validate`, `B::Validate`)
// gets a symbol card when at most this many members carry it.
const MAX_CARD_MEMBER_MATCHES = 10;
const MAX_EXACT_SYMBOL_NODES = 5;
const IDENTIFIER_TOKEN = /[A-Za-z_$][\w$]*(?:(?:::|\.)[A-Za-z_$][\w$]*)*/g;

// Plain words ("local", "index") only count when they are the whole query; otherwise a token
// must look like code: `_`, `$`, a `.`/`::` qualifier, or a camelCase transition.
const IDENTIFIER_SHAPE = /[_$]|\.|::|[a-z][A-Z]/;

// Symbol nodes for a name a user wrote: the exact label in `.` or `::` form, else, for a bare name,
// any member with that name (`connect_or_spawn` -> `DaemonClient::connect_or_spawn`). GLOB, not LIKE:
// `_` is a wildcard in LIKE. Names come from identifier regexes, so they hold no GLOB metacharacters.
async function findSymbolNodes(
  repo: ReturnType<typeof createWorkspaceRepository>,
  name: string,
): Promise<Array<Record<string, unknown>>> {
  const columns = `graph_nodes.id AS node_id, graph_nodes.label, chunks.id, chunks.content,
    chunks.heading, chunks.metadata, documents.path`;
  const from = `FROM graph_nodes
    INNER JOIN chunks ON chunks.id = graph_nodes.ref_id
    INNER JOIN documents ON documents.id = chunks.document_id
    WHERE graph_nodes.type = 'symbol'`;
  const forms = [...new Set([name, name.replaceAll(".", "::"), name.replaceAll("::", ".")])];
  const exact = await repo.queryRaw(
    `SELECT ${columns} ${from} AND graph_nodes.label IN (${forms.map(() => "?").join(",")})
     ORDER BY documents.path, chunks.id`,
    forms,
  );
  if (exact.length > 0 || name.includes(".") || name.includes("::")) return exact;
  return repo.queryRaw(
    `SELECT ${columns} ${from} AND (graph_nodes.label GLOB ? OR graph_nodes.label GLOB ?)
     ORDER BY documents.path, chunks.id`,
    [`*::${name}`, `*.${name}`],
  );
}

// `@Injectable`, `@Component`, `@customElement` in a query: symbols carrying that decorator.
const DECORATOR_TOKEN = /@([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/g;
const MAX_DECORATED_SYMBOLS = 20;

// Symbol nodes whose decorators include `name`, written bare or qualified (`ng.Input`).
async function findDecoratedSymbols(
  repo: ReturnType<typeof createWorkspaceRepository>,
  name: string,
): Promise<Array<Record<string, unknown>>> {
  return repo.queryRaw(
    `SELECT graph_nodes.id AS node_id, graph_nodes.label, chunks.id, chunks.content,
            chunks.heading, chunks.metadata, documents.path
       FROM graph_nodes
       INNER JOIN chunks ON chunks.id = graph_nodes.ref_id
       INNER JOIN documents ON documents.id = chunks.document_id
      WHERE graph_nodes.type = 'symbol'
        AND EXISTS (
          SELECT 1 FROM json_each(graph_nodes.metadata, '$.decorators')
           WHERE json_each.value = ? OR json_each.value GLOB ?
        )
      ORDER BY documents.path, chunks.id
      LIMIT ?`,
    [name, `*.${name}`, MAX_DECORATED_SYMBOLS],
  );
}

// Chunks whose symbol label equals a query identifier, in query-token order, after symbols
// carrying a decorator the query names (`@Injectable`). Reads the already-built graph; an
// unbuilt graph yields no hits.
async function exactSymbolSearch(rootPath: string, query: string): Promise<ChunkHit[]> {
  const whole = query.trim();
  const tokens = [...new Set(query.match(IDENTIFIER_TOKEN) ?? [])].filter(
    (t) => t.length >= 3 && (t === whole || IDENTIFIER_SHAPE.test(t)),
  );
  const repo = createWorkspaceRepository(rootPath);
  const seenPaths = new Set<string>();
  const hits: ChunkHit[] = [];

  for (const [, decorator] of query.matchAll(DECORATOR_TOKEN)) {
    for (const row of await findDecoratedSymbols(repo, decorator!)) {
      const path = String(row.path);
      if (seenPaths.has(path)) continue;
      seenPaths.add(path);
      hits.push({
        id: String(row.id),
        path,
        content: String(row.content),
        score: 1,
        heading: row.heading ? String(row.heading) : null,
        metadata: safeParseJson(String(row.metadata ?? "{}"), {}),
      });
    }
  }

  for (const token of tokens) {
    const rows = await findSymbolNodes(repo, token);
    if (rows.length > MAX_EXACT_SYMBOL_NODES) continue;
    for (const row of rows) {
      const path = String(row.path);
      if (seenPaths.has(path)) continue;
      seenPaths.add(path);
      hits.push({
        id: String(row.id),
        path,
        content: String(row.content),
        score: 1,
        heading: row.heading ? String(row.heading) : null,
        metadata: safeParseJson(String(row.metadata ?? "{}"), {}),
      });
    }
  }
  return hits;
}

const FILE_NAME_LIMIT = 10;
const COMMON_FILE_NAME_FILES = 2;

// Project and build files are named after the project they build (Ordering.API.csproj,
// build.gradle in an `orders` module) and repeat its module words in a few short lines, so a
// question about the code ("how is an order created") matches them by file name and by BM25 as
// well as the code they build. Unless the question is about the build, the file name stage skips
// them and full-text search ranks them as non-code files at half weight (`demoteProjectFiles`,
// which names the same extensions in SQL).
const PROJECT_FILE = /\.(?:csproj|gradle|xml)$/i;
// Compared with queryTerms output, which drops plural endings ("packages" -> "package").
const BUILD_WORDS = new Set([
  "build",
  "csproj",
  "dependencie",
  "dependency",
  "gradle",
  "maven",
  "msbuild",
  "nuget",
  "package",
  "plugin",
  "pom",
  "reference",
  "sdk",
  "xml",
]);

// Lowercased first: queryTerms drops plural endings only from lowercase words.
function asksAboutBuild(query: string): boolean {
  return queryTerms(query.toLowerCase()).some((term) => BUILD_WORDS.has(term));
}

// Words of a path segment: camelCase, snake_case, kebab-case and dots split, lowercased.
const pathWords = (segment: string) =>
  segment
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 2);

// A query term names a path word when they are equal, or when both have four or more letters and
// one starts with the other: "authentication" ~ "auth", "token" ~ "tokenizer", "provid" ~ "provider".
const namesWord = (term: string, word: string) =>
  term === word ||
  (term.length >= 4 && word.length >= 4 && (word.startsWith(term) || term.startsWith(word)));

// Files whose name the question spells out ("React Query client" -> lib/query/queryClient.ts),
// ranked by how much of the file name it covers. Graphify scores node and file names far above
// body text; BM25 alone lets long files that repeat the words win. A name identifies a file only
// when it is nearly unique, so one shared by more than two files (types, index, page) counts only
// when its directory is named too, and a partly covered name needs two matching words (one
// generic word such as "core" does not pick out mcp-core.ts).
interface FileNameIndex {
  generation: number;
  files: Array<{ path: string; name: string; nameWords: string[]; dirWords: string[] }>;
  nameCounts: Map<string, number>;
}

// Indexing advances the generation before writing, so reads during a run must bypass the cache.
const fileNameIndexes = new Map<string, FileNameIndex>();

async function loadFileNameIndex(rootPath: string, generation: number | undefined) {
  const cached = fileNameIndexes.get(rootPath);
  if (cached && cached.generation === generation) return cached;
  const repo = createWorkspaceRepository(rootPath);
  const files = (await repo.queryRaw("SELECT path FROM documents")).map((row) => {
    const filePath = String(row.path);
    const segments = filePath.split("/");
    const name = segments[segments.length - 1]!.replace(/\..*$/, "");
    return {
      path: filePath,
      name: name.toLowerCase(),
      nameWords: pathWords(name),
      dirWords: pathWords(segments[segments.length - 2] ?? ""),
    };
  });
  const nameCounts = new Map<string, number>();
  for (const file of files) nameCounts.set(file.name, (nameCounts.get(file.name) ?? 0) + 1);
  if (generation !== undefined) fileNameIndexes.set(rootPath, { generation, files, nameCounts });
  return { files, nameCounts };
}

async function fileNameSearch(
  rootPath: string,
  generation: number | undefined,
  query: string,
  aboutBuild: boolean,
): Promise<ChunkHit[]> {
  const terms = queryTerms(query).map((term) => term.toLowerCase());
  if (terms.length === 0) return [];

  const { files, nameCounts } = await loadFileNameIndex(rootPath, generation);

  const named = (words: string[]) =>
    words.filter((word) => terms.some((term) => namesWord(term, word))).length;
  const matches = files.flatMap((file) => {
    if (!aboutBuild && PROJECT_FILE.test(file.path)) return [];
    const nameHits = named(file.nameWords);
    const dirHits = named(file.dirWords);
    const coverage = file.nameWords.length === 0 ? 0 : nameHits / file.nameWords.length;
    if (coverage < 0.5 || (coverage < 1 && nameHits < 2)) return [];
    if ((nameCounts.get(file.name) ?? 0) > COMMON_FILE_NAME_FILES && dirHits === 0) return [];
    return [{ path: file.path, coverage, nameHits, dirHits }];
  });
  matches.sort(
    (a, b) =>
      b.coverage - a.coverage ||
      b.nameHits - a.nameHits ||
      b.dirHits - a.dirHits ||
      a.path.length - b.path.length ||
      a.path.localeCompare(b.path),
  );
  const top = matches.slice(0, FILE_NAME_LIMIT).map((match) => match.path);
  if (top.length === 0) return [];

  // Each file is represented by its first chunk.
  const rows = await createWorkspaceRepository(rootPath).queryRaw(
    `SELECT chunks.id, chunks.content, chunks.heading, chunks.metadata, documents.path
     FROM chunks
     INNER JOIN documents ON documents.id = chunks.document_id
     WHERE documents.path IN (${top.map(() => "?").join(",")})
       AND chunks.chunk_index = (
         SELECT MIN(first.chunk_index) FROM chunks AS first WHERE first.document_id = chunks.document_id
       )`,
    top,
  );
  const byPath = new Map(rows.map((row) => [String(row.path), row]));
  return top.flatMap((filePath) => {
    const row = byPath.get(filePath);
    if (!row) return [];
    return [
      {
        id: String(row.id),
        path: filePath,
        content: String(row.content),
        score: 1,
        heading: row.heading ? String(row.heading) : null,
        metadata: safeParseJson(String(row.metadata ?? "{}"), {}),
      },
    ];
  });
}

const IDENT = String.raw`([A-Za-z_$][\w$]*(?:(?:::|\.)[A-Za-z_$][\w$]*)*)`;
const CALLER_QUERIES = [
  new RegExp(String.raw`^(?:what|who|which \w+) (?:calls|uses|invokes) ${IDENT}\??$`, "i"),
  new RegExp(String.raw`^callers of ${IDENT}\??$`, "i"),
];
const CALLEE_QUERIES = [
  new RegExp(String.raw`^what does ${IDENT} (?:call|use|invoke)\??$`, "i"),
  new RegExp(String.raw`^callees of ${IDENT}\??$`, "i"),
];

// "what calls X" / "what does X call": chunks one `calls` edge away from the unique symbol X,
// excluding X's own file. Anything else, or an ambiguous X, yields no hits.
async function relationSearch(rootPath: string, query: string): Promise<ChunkHit[]> {
  const q = query.trim().replace(/\s+/g, " ");
  const callerMatch = CALLER_QUERIES.map((rx) => q.match(rx)).find(Boolean);
  const calleeMatch = callerMatch ? null : CALLEE_QUERIES.map((rx) => q.match(rx)).find(Boolean);
  const name = (callerMatch ?? calleeMatch)?.[1];
  if (!name) return [];

  const repo = createWorkspaceRepository(rootPath);
  const targets = await findSymbolNodes(repo, name);
  if (targets.length !== 1) return [];
  const target = targets[0]!;

  // "what does X call" includes X's nested functions: their calls are part of X's behavior.
  const sources = callerMatch
    ? [target.node_id]
    : (
        await repo.queryRaw(
          `SELECT graph_nodes.id FROM graph_nodes
           INNER JOIN chunks ON chunks.id = graph_nodes.ref_id
           INNER JOIN documents ON documents.id = chunks.document_id
           WHERE graph_nodes.type = 'symbol' AND documents.path = ?
             AND (graph_nodes.id = ? OR graph_nodes.label GLOB ? OR graph_nodes.label GLOB ?)`,
          [target.path, target.node_id, `${target.label}.*`, `${target.label}::*`],
        )
      ).map((row) => row.id);
  const [near, far] = callerMatch ? ["from_node_id", "to_node_id"] : ["to_node_id", "from_node_id"];
  const rows = await repo.queryRaw(
    `SELECT chunks.id, chunks.content, chunks.heading, chunks.metadata, documents.path
     FROM graph_edges
     INNER JOIN graph_nodes ON graph_nodes.id = graph_edges.${near}
     INNER JOIN chunks ON chunks.id = graph_nodes.ref_id
     INNER JOIN documents ON documents.id = chunks.document_id
     WHERE graph_edges.type = 'calls' AND graph_edges.${far} IN (${sources.map(() => "?").join(",")})
       AND documents.path <> ?
     ORDER BY documents.path, chunks.id`,
    [...sources, target.path],
  );

  const seenPaths = new Set<string>();
  return rows.flatMap((row) => {
    const path = String(row.path);
    if (seenPaths.has(path)) return [];
    seenPaths.add(path);
    return [
      {
        id: String(row.id),
        path,
        content: String(row.content),
        score: 1,
        heading: row.heading ? String(row.heading) : null,
        metadata: safeParseJson(String(row.metadata ?? "{}"), {}),
      },
    ];
  });
}

/** A graph neighbor. `usesSeedIds` holds the seed chunks it reached through edges on which it is
 * the caller, importer or subclass: code that uses a seed rather than code a seed uses. */
export interface GraphHit extends ChunkHit {
  usesSeedIds: string[];
}

/** Reorders `entries` so each path in `anchors` comes after its anchor path, moving it no further
 * than that; everything else keeps its order. */
export function keepBelowAnchors<T extends { item: { path: string } }>(
  entries: T[],
  anchors: Map<string, string>,
): T[] {
  const out: T[] = [];
  const placed = new Set<string>();
  const waiting = new Map<string, T[]>();
  const place = (entry: T) => {
    out.push(entry);
    placed.add(entry.item.path);
    const next = waiting.get(entry.item.path);
    if (!next) return;
    waiting.delete(entry.item.path);
    for (const held of next) place(held);
  };
  for (const entry of entries) {
    const anchor = anchors.get(entry.item.path);
    if (anchor && !placed.has(anchor)) {
      waiting.set(anchor, [...(waiting.get(anchor) ?? []), entry]);
    } else {
      place(entry);
    }
  }
  for (const held of waiting.values()) for (const entry of held) place(entry);
  return out;
}

export async function graphExpand(
  rootPath: string,
  seedIds: string[],
  depth: number,
  limit: number,
): Promise<GraphHit[]> {
  if (seedIds.length === 0) return [];

  const repo = createWorkspaceRepository(rootPath);
  const placeholders = seedIds.map(() => "?").join(",");

  const results = await repo.queryRaw(
    `WITH RECURSIVE walk(node_id, depth, seed, uses_seed) AS (
      SELECT id, 0, ref_id, 1
      FROM graph_nodes
      WHERE type = 'symbol'
        AND ref_id IN (${placeholders})
      UNION
      SELECT
        CASE
          WHEN graph_edges.from_node_id = walk.node_id THEN graph_edges.to_node_id
          ELSE graph_edges.from_node_id
        END,
        walk.depth + 1,
        walk.seed,
        CASE WHEN graph_edges.from_node_id = walk.node_id THEN 0 ELSE walk.uses_seed END
      FROM walk
      INNER JOIN graph_edges
        ON graph_edges.from_node_id = walk.node_id
        OR graph_edges.to_node_id = walk.node_id
      WHERE walk.depth < ?
    ),
    candidate_chunks AS (
      SELECT
        chunks.id,
        MIN(walk.depth) AS distance,
        GROUP_CONCAT(DISTINCT CASE WHEN walk.uses_seed = 1 THEN walk.seed END) AS uses_seeds,
        MIN((
          SELECT COUNT(*) FROM graph_edges
          WHERE graph_edges.from_node_id = graph_nodes.id
            OR graph_edges.to_node_id = graph_nodes.id
        )) AS degree,
        documents.path AS path
      FROM walk
      INNER JOIN graph_nodes ON graph_nodes.id = walk.node_id
      INNER JOIN chunks ON chunks.id = graph_nodes.ref_id
      INNER JOIN documents ON documents.id = chunks.document_id
      WHERE graph_nodes.type = 'symbol'
        AND walk.depth > 0
        AND chunks.id NOT IN (${placeholders})
      GROUP BY chunks.id, documents.path
      ORDER BY distance, degree, documents.path, chunks.id
      LIMIT ?
    )
    SELECT
      chunks.id, chunks.content, chunks.heading, chunks.metadata,
      documents.path, candidate_chunks.uses_seeds,
      1.0 / (candidate_chunks.distance + 1) AS score
    FROM candidate_chunks
    INNER JOIN chunks ON chunks.id = candidate_chunks.id
    INNER JOIN documents ON documents.id = chunks.document_id
    ORDER BY candidate_chunks.distance, candidate_chunks.degree, documents.path, chunks.id`,
    [...seedIds, depth, ...seedIds, limit * 5],
  );

  const seenPaths = new Set<string>();
  return results
    .map((row) => ({
      id: String(row.id),
      path: String(row.path),
      content: String(row.content),
      score: Number(row.score ?? 0),
      heading: row.heading ? String(row.heading) : null,
      metadata: safeParseJson(String(row.metadata ?? "{}"), {}),
      usesSeedIds: String(row.uses_seeds ?? "")
        .split(",")
        .filter(Boolean),
    }))
    .filter((row) => {
      if (seenPaths.has(row.path)) return false;
      seenPaths.add(row.path);
      return true;
    })
    .slice(0, limit);
}

/**
 * Scales the scores of lowered entries (already at the end of `entries`) to below the lowest
 * score of the others, keeping their order. Unchanged when nothing or everything is lowered.
 */
export function lowerScores<T extends { item: { path: string }; score: number }>(
  entries: T[],
  rules: RankRules,
): T[] {
  if (rules.empty) return entries;
  const isLowered = (entry: T) => rules.isLowered(entry.item.path);
  const normal = entries.filter((entry) => !isLowered(entry));
  const lowered = entries.filter(isLowered);
  if (normal.length === 0 || lowered.length === 0) return entries;
  const floor = Math.min(...normal.map((entry) => entry.score));
  const top = Math.max(...lowered.map((entry) => entry.score));
  if (!(floor > 0) || !(top > 0)) {
    // Scores that are not positive cannot be scaled; step down from the floor instead.
    return entries.map((entry, index) =>
      isLowered(entry) ? { ...entry, score: floor - 1 - index * 1e-6 } : entry,
    );
  }
  // The top lowered score lands at half the floor; the rest keep their ratios.
  const scale = (floor / top) * 0.5;
  return entries.map((entry) =>
    isLowered(entry) ? { ...entry, score: entry.score * scale } : entry,
  );
}

interface CodeQueryBaseInput {
  workspaceId: string;
  query: string;
  limit?: number;
  maxTokens?: number;
  /**
   * Log this query to `query_logs`, the agent token-savings telemetry the
   * dashboard sums. Off by default: only agent calls belong there, and the
   * MCP server logs those itself after measuring the response it sends.
   * Searches from the web UI and `openez query` are made by a person.
   */
  recordMetrics?: boolean;
  /**
   * Work out `metrics.selectedFullFileTokens` and `estimatedTokensSaved`: the exact token count
   * of every selected file, whole. Defaults to `recordMetrics`. The MCP server sets it, since it
   * logs the savings itself; other callers skip the counting and get 0 with method
   * `not-measured`.
   */
  measureSavings?: boolean;
}

export type CodeQueryInput = CodeQueryBaseInput &
  (
    | {
        skipGraphExpand: true;
        ensureGraph?: never;
      }
    | {
        skipGraphExpand?: false;
        ensureGraph: (workspaceId: string) => Promise<void>;
      }
  );

/** Result files whose content on disk differs from the index, in input order. */
async function findStaleFiles(
  repo: ReturnType<typeof createWorkspaceRepository>,
  rootPath: string,
  paths: Array<string | undefined>,
): Promise<Array<{ path: string; state: "changed" | "deleted" }>> {
  const stale: Array<{ path: string; state: "changed" | "deleted" }> = [];
  for (const filePath of new Set(paths.filter((entry): entry is string => Boolean(entry)))) {
    const indexed = await repo.getDocumentByPath(filePath);
    if (!indexed) continue;
    const state = fileChangedSinceIndex(rootPath, indexed);
    if (state) stale.push({ path: filePath, state });
  }
  return stale;
}

/**
 * What an agent would read without OpenEZ: each selected file whole, as it is on disk now,
 * counted with the same tokenizer as the response. Summing stored chunk counts overstated it,
 * because a class and each of its methods (and nested functions) are separate chunks over the
 * same lines, split chunks overlap, and stored counts are chars/4. A file that can no longer be
 * read adds nothing. Counting is the slow part, so a file that has not changed since indexing
 * reuses the count saved for its content, and a new count is saved for next time.
 */
async function selectedFileTokens(
  repo: ReturnType<typeof createWorkspaceRepository>,
  paths: Iterable<string>,
  stalePaths: Set<string>,
  maxFileBytes: number,
  readLines: (relativePath: string) => string[] | null,
): Promise<number> {
  const documents: Array<{
    path: string;
    document: Awaited<ReturnType<typeof repo.getDocumentByPath>>;
  }> = [];
  for (const filePath of paths) {
    documents.push({
      path: filePath,
      document: stalePaths.has(filePath) ? null : await repo.getDocumentByPath(filePath),
    });
  }
  const saved = await repo
    .getDocumentTokenCounts(documents.flatMap(({ document }) => (document ? [document.id] : [])))
    .catch(() => new Map<string, { contentHash: string; tokens: number }>());
  const toSave: Array<{ documentId: string; contentHash: string; tokens: number }> = [];
  let total = 0;
  for (const { path: filePath, document } of documents) {
    const hit = document ? saved.get(document.id) : undefined;
    // An unchanged file is as big as when indexed; over the size limit the reader returns null.
    if (document && hit && hit.contentHash === document.contentHash) {
      if (document.sizeBytes <= maxFileBytes) total += hit.tokens;
      continue;
    }
    const lines = readLines(filePath);
    if (!lines) continue;
    const tokens = countTokens(lines.join("\n"));
    total += tokens;
    if (document)
      toSave.push({ documentId: document.id, contentHash: document.contentHash, tokens });
  }
  // The cache is an optimisation: a busy or read-only database just means counting again.
  await repo.saveDocumentTokenCounts(toSave).catch(() => {});
  return total;
}

export async function codeQuery(input: CodeQueryInput): Promise<CodeQueryResult> {
  if (!input.skipGraphExpand && !input.ensureGraph) {
    throw new Error(
      "codeQuery: ensureGraph callback is required when skipGraphExpand is false. " +
        "Pass ensureGraphReady from @openez-graph/indexer, or set skipGraphExpand: true.",
    );
  }

  // Indexing can commit while the graph builds. Read the filename cache generation afterward.
  if (!input.skipGraphExpand) await input.ensureGraph(input.workspaceId);
  const registry = createRegistryRepository();
  const workspace = await registry.getWorkspace(input.workspaceId);
  if (!workspace) {
    throw new Error(`Workspace '${input.workspaceId}' not found`);
  }

  const settings = getDefaultSettings();
  const retrieval = settings.retrieval;
  const finalLimit = input.limit ?? retrieval.finalLimit;
  const maxTokens = input.maxTokens ?? retrieval.maxContextTokens;

  const repo = createWorkspaceRepository(workspace.rootPath);
  repo.ensureFtsReady();

  console.error(
    `[retrieval] query: "${input.query}" | fts_limit=${retrieval.textLimit} vector_limit=${retrieval.vectorLimit}`,
  );
  const aboutBuild = asksAboutBuild(input.query);
  const [ftsResults, vectorResults, exactResults, fileNameResults, relationResults] =
    await Promise.all([
      repo.fullTextSearch(input.query, retrieval.textLimit, { demoteProjectFiles: !aboutBuild }),
      vectorSearch(workspace.rootPath, input.query, retrieval.vectorLimit),
      exactSymbolSearch(workspace.rootPath, input.query),
      fileNameSearch(
        workspace.rootPath,
        workspace.indexingStatus === "running" ? undefined : workspace.indexGeneration,
        input.query,
        aboutBuild,
      ),
      relationSearch(workspace.rootPath, input.query),
    ]);
  console.error(
    `[retrieval] results: fts=${ftsResults.length} vector=${vectorResults.length} exact=${exactResults.length}`,
  );

  // RRF fusion: FTS 2x, vector 1x, exact symbol 3x, file name 2x. Vector can boost files FTS
  // ranked low; a chunk that defines a queried identifier outranks ones that merely mention it.
  const lists = [
    { results: ftsResults, weight: 2 },
    { results: vectorResults, weight: 1 },
    { results: exactResults, weight: 3 },
    { results: fileNameResults, weight: 2 },
  ].filter((list) => list.results.length > 0);
  let fused = reciprocalRankFusion(
    lists.map((list) => list.results.map((item) => ({ item, score: item.score }))),
    60,
    lists.map((list) => list.weight),
    (item) => item.path,
  );
  // `~` lines in .openezignore: those paths stay in the results but after the others, and are
  // not used as graph seeds.
  const rankRules = loadRankRules(workspace.rootPath);
  const pathOfEntry = (entry: { item: { path: string } }) => entry.item.path;
  fused = sinkLowered(fused, rankRules, pathOfEntry);

  if (!input.skipGraphExpand) {
    const graphResults = await graphExpand(
      workspace.rootPath,
      fused
        .filter((entry) => !rankRules.isLowered(entry.item.path))
        .slice(0, Math.min(finalLimit, 5))
        .map((entry) => entry.item.id),
      retrieval.graphHops,
      retrieval.maxGraphNeighbors,
    );
    const fusedItemsByPath = new Map(fused.map((entry) => [entry.item.path, entry.item]));
    const beforeGraph = fused;

    fused = reciprocalRankFusion(
      [
        fused,
        graphResults.map((item) => ({
          item: fusedItemsByPath.get(item.path) ?? item,
          score: item.score,
        })),
      ],
      60,
      [1, 0.25],
      (item) => item.path,
    );

    // Code that uses a seed (its callers: tests, examples, tutorials) is relevant because the seed
    // is, so the graph may lift it to just below the highest such seed, never above it; otherwise
    // a well-used match is pushed out of the top results by its own usages. Code a seed uses may
    // still rise above it (a test's match lifts the implementation it calls). A neighbor that
    // already ranked above that seed on its own text match keeps its place.
    const beforeIndex = new Map(beforeGraph.map((entry, index) => [entry.item.path, index]));
    const seedPathById = new Map(beforeGraph.map((entry) => [entry.item.id, entry.item.path]));
    const anchors = new Map<string, string>();
    for (const hit of graphResults) {
      const seedPaths = hit.usesSeedIds.flatMap((id) => seedPathById.get(id) ?? []);
      const anchor = seedPaths
        .filter((seedPath) => seedPath !== hit.path)
        .sort((left, right) => beforeIndex.get(left)! - beforeIndex.get(right)!)[0];
      const own = beforeIndex.get(hit.path);
      if (anchor && (own === undefined || own > beforeIndex.get(anchor)!)) {
        anchors.set(hit.path, anchor);
      }
    }
    fused = keepBelowAnchors(fused, anchors);

    // RRF ranks by position only, so the graph's small boost lifts any neighbor over the entry
    // above it, however strong that entry's own match. These keep their pre-graph rank: the best
    // text match, files defining a queried symbol, and documents (the graph only links code, so
    // its boost would push every document down). The graph reorders the remaining slots.
    const exactPaths = new Set(exactResults.map((item) => item.path));
    const pinned = beforeGraph.flatMap((entry, index) =>
      index === 0 || exactPaths.has(entry.item.path) || DOCUMENT_PATH.test(entry.item.path)
        ? [{ entry, index }]
        : [],
    );
    if (pinned.length > 0) {
      const pinnedPaths = new Set(pinned.map(({ entry }) => entry.item.path));
      const reordered = fused.filter((entry) => !pinnedPaths.has(entry.item.path));
      for (const { entry, index } of pinned) reordered.splice(index, 0, entry);
      fused = reordered;
    }
  }

  // A relation question is answered by the graph, so its callers/callees lead the ranking.
  if (relationResults.length > 0) {
    const relationPaths = new Set(relationResults.map((item) => item.path));
    const topScore = fused[0]?.score ?? 1;
    fused = [
      ...relationResults.map((item) => ({ item, score: topScore })),
      ...fused.filter((entry) => !relationPaths.has(entry.item.path)),
    ];
  }

  // The graph and relation stages may lift a lowered path again. Their scores are scaled below
  // the lowest other score too, since callers merging several workspaces sort by score.
  fused = lowerScores(sinkLowered(fused, rankRules, pathOfEntry), rankRules);

  const maxFileBytes = await resolveMaxFileBytes(registry);
  const readLines = createSourceReader(workspace.rootPath, maxFileBytes);

  // A query that names a symbol gets a symbol card first: where it is defined,
  // who calls it (with call-site lines), what it calls, and its numbered
  // source. The card takes at most half the budget; ranked snippets fill the rest.
  const asked = input.skipGraphExpand ? undefined : symbolQuery(input.query);
  const reference = asked?.reference;
  const card = reference
    ? await symbolCard({
        workspaceId: input.workspaceId,
        reference,
        maxTokens: Math.floor(maxTokens / 2),
        readLines,
        maxMemberMatches: MAX_CARD_MEMBER_MATCHES,
      })
    : null;

  const selected: Array<ChunkHit & { block: string }> = [];
  let usedTokens = card ? countTokens(card.text) : 0;
  const seenPaths = new Set<string>();

  for (const entry of fused) {
    if (selected.length >= finalLimit) break;
    if (seenPaths.has(entry.item.path)) continue;
    // The card already shows the definition.
    if (card && overlaps(entry.item, card.definition)) continue;

    const chunk = { ...entry.item, score: entry.score };
    const block = formatContextBlock(chunk, readLines);
    const tokenCount = countTokens(block);
    if (usedTokens + tokenCount > maxTokens) continue;

    selected.push({ ...chunk, block });
    usedTokens += tokenCount;
    seenPaths.add(entry.item.path);
  }

  const sources = selected.map((chunk) => {
    const source = sourceFromChunk(chunk, "retrieved-context");
    return rankRules.isLowered(chunk.path) ? { ...source, lowered: true } : source;
  });
  if (card) {
    const definition = {
      path: card.definition.path,
      startLine: card.definition.startLine,
      endLine: card.definition.endLine,
      score: 1,
      reason: "symbol-definition",
    };
    // For "what calls X" the callers are the answer; X's own file comes after them.
    if (asked?.relation) sources.push(definition);
    else sources.unshift(definition);
  }
  const uniquePaths = new Set(sources.map((source) => source.path));
  const allCandidatePaths = new Set(fused.map((e) => e.item.path));
  const staleFiles = await findStaleFiles(repo, workspace.rootPath, [
    ...uniquePaths,
    ...(card ? [...card.callers, ...card.callees].map((entry) => entry.path) : []),
  ]);
  const answerContext = [
    ...(staleFiles.length > 0 ? [formatStaleWarning(staleFiles)] : []),
    ...(card ? [card.text] : []),
    ...selected.map((chunk) => chunk.block),
  ].join("\n\n");
  const retrievalTokens = countTokens(JSON.stringify({ answerContext, sources }));
  const measureSavings = input.measureSavings ?? input.recordMetrics === true;
  const selectedFullFileTokens = measureSavings
    ? await selectedFileTokens(
        repo,
        uniquePaths,
        new Set(staleFiles.map((file) => file.path)),
        maxFileBytes,
        readLines,
      )
    : 0;
  const estimatedTokensSaved = Math.max(0, selectedFullFileTokens - retrievalTokens);
  const metrics: CodeQueryResult["metrics"] = {
    retrievalTokens,
    selectedFullFileTokens,
    estimatedTokensSaved,
    candidateFiles: allCandidatePaths.size,
    selectedFiles: uniquePaths.size,
    method: measureSavings ? "selected-full-files-minus-retrieval-payload" : "not-measured",
  };

  if (input.recordMetrics === true) {
    await repo.insertQueryLog({
      query: input.query,
      mode: "code_query",
      resultCount: selected.length,
      tokensReturned: retrievalTokens,
      tokensSaved: estimatedTokensSaved,
      // Legacy column name; this is the number of ranked candidate files.
      filesScanned: allCandidatePaths.size,
    });
  }

  return {
    answerContext,
    sources,
    metrics,
    ...(staleFiles.length > 0 ? { staleFiles } : {}),
    ...(card
      ? {
          symbol: {
            label: card.symbol.label,
            path: card.definition.path,
            startLine: card.definition.startLine,
            endLine: card.definition.endLine,
            totalCallers: card.totalCallers,
            totalCallees: card.totalCallees,
            callers: card.callers.map((caller) => ({
              label: caller.label,
              path: caller.path,
              line: caller.callLine ?? caller.startLine,
              ...(caller.callLines && caller.callLines.length > 1
                ? { lines: caller.callLines }
                : {}),
              ...(caller.overloads ? { overloads: caller.overloads } : {}),
            })),
            callees: card.callees.map((callee) => ({
              label: callee.label,
              path: callee.path,
              line: callee.startLine,
            })),
            ...(card.supertypes.length > 0
              ? {
                  supertypes: card.supertypes.map((entry) => ({
                    label: entry.label,
                    path: entry.path,
                    line: entry.startLine,
                    relation: entry.relation,
                  })),
                }
              : {}),
            ...(card.subtypes.length > 0
              ? {
                  subtypes: card.subtypes.map((entry) => ({
                    label: entry.label,
                    path: entry.path,
                    line: entry.startLine,
                    relation: entry.relation,
                  })),
                }
              : {}),
          },
        }
      : {}),
  };
}

/** @deprecated Use codeQuery. */
export const memoryQuery = codeQuery;

function safeParseJson(
  value: string | undefined,
  fallback: Record<string, unknown>,
): Record<string, unknown> {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return fallback;
  }
}
