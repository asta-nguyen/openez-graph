import { createRegistryRepository, createWorkspaceRepository } from "@openez-graph/db";

import { loadRankRules, sinkLowered } from "./rank-rules";
import { countTokens, truncateToTokenLimit } from "./tokenizer";
import type {
  CodeContextResult,
  CodeSymbolContext,
  GraphNeighborResult,
  InheritanceRelation,
} from "./types";
/** Label of a caller that is a file's top-level code. */
export const MODULE_CALLER_LABEL = "top-level code";

function metadata(node: Record<string, unknown>): Record<string, unknown> {
  return typeof node.metadata === "object" && node.metadata !== null
    ? (node.metadata as Record<string, unknown>)
    : {};
}

function compactNode(node: Record<string, unknown>): GraphNeighborResult["nodes"][number] {
  const meta = metadata(node);
  const result: GraphNeighborResult["nodes"][number] = {
    id: String(node.id),
    type: String(node.type),
    label: String(node.label),
  };
  const filePath = meta.filePath ?? meta.path;
  if (typeof filePath === "string") result.path = filePath;
  if (typeof meta.startLine === "number") result.startLine = meta.startLine;
  if (typeof meta.endLine === "number") result.endLine = meta.endLine;
  return result;
}

export async function graphNeighbors(input: {
  workspaceId: string;
  nodeId?: string;
  label?: string;
  edgeTypes?: string[];
  depth?: number;
  limit?: number;
}): Promise<GraphNeighborResult> {
  const registry = createRegistryRepository();
  const workspace = await registry.getWorkspace(input.workspaceId);
  if (!workspace) throw new Error(`Workspace '${input.workspaceId}' not found`);

  const searchLabel = input.label ?? input.nodeId;
  if (!searchLabel) throw new Error("Either nodeId or label is required");

  const limit = input.limit ?? 50;
  const repo = createWorkspaceRepository(workspace.rootPath);
  const result = await repo.graphNeighbors(searchLabel, input.depth ?? 1, limit, {
    edgeTypes: input.edgeTypes,
  });
  const allNodes = result.nodes.map(compactNode);
  const labels = new Map(allNodes.map((node) => [node.id, node.label]));
  const edgeTypes = input.edgeTypes?.length ? new Set(input.edgeTypes) : undefined;
  const edges = result.edges
    .filter((edge) => !edgeTypes || edgeTypes.has(String(edge.type)))
    .flatMap((edge) => {
      const from = labels.get(String(edge.from_node_id));
      const to = labels.get(String(edge.to_node_id));
      if (!from || !to) return [];
      const compact: GraphNeighborResult["edges"][number] = { from, to, type: String(edge.type) };
      if (typeof edge.weight === "number") compact.weight = edge.weight;
      return [compact];
    })
    .slice(0, limit);

  // Keep the seeds plus the nodes the kept edges touch, so truncating edges
  // does not leave unconnected nodes behind.
  // Seeds are every node the label names, including members found by a bare
  // name (`Validate` -> `OrderService::Validate`).
  const seedIds = new Set(repo.findGraphNodes(searchLabel, limit).map((node) => String(node.id)));
  const keptLabels = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  const nodes = allNodes.filter(
    (node, index) => index === 0 || seedIds.has(node.id) || keptLabels.has(node.label),
  );
  return { nodes, edges };
}

const TEST_PATH =
  /(^|\/)(__tests__|tests?|spec|__mocks__)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/;

/** True for a path that looks like a test file (`tests/`, `*.test.ts`, `test_x.py`, `x_test.go`, ...). */
export function isTestPath(filePath: string): boolean {
  return TEST_PATH.test(filePath);
}

function parseJson(value: unknown): Record<string, unknown> {
  try {
    return JSON.parse(String(value ?? "{}")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Most other definitions of an ambiguous name that code_context lists. */
const MAX_OTHER_DEFINITIONS = 20;
/** Java, C# and C++ files: the indexer links calls to the overloads whose
 *  parameter count fits the call (see overload-arity.ts in the indexer). */
const ARITY_OVERLOAD_EXTENSIONS = /^\.(java|cs|csx|cpp|cc|cxx|c\+\+|hpp|hh|hxx|h\+\+|h)$/;
/** Extensions match case-insensitively, as the indexer's language detection
 *  does, except `.C` (C++) versus `.c` (C). */
function isArityOverloadPath(filePath: string): boolean {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return false;
  const extension = filePath.slice(dot);
  return extension === ".C" || ARITY_OVERLOAD_EXTENSIONS.test(extension.toLowerCase());
}

export async function codeContext(input: {
  workspaceId: string;
  symbolOrPath: string;
  hops?: number;
  limit?: number;
  maxTokens?: number;
}): Promise<CodeContextResult> {
  const registry = createRegistryRepository();
  const workspace = await registry.getWorkspace(input.workspaceId);
  if (!workspace) throw new Error(`Workspace '${input.workspaceId}' not found`);

  const repo = createWorkspaceRepository(workspace.rootPath);
  const limit = input.limit ?? 50;

  // Pick the target symbol. A label shared by several symbols resolves to
  // the most-called one (paths lowered by `~` lines in .openezignore last,
  // then test paths); the rest are listed in `otherDefinitions` so the caller
  // can ask again with `path#symbol`.
  const rankRules = loadRankRules(workspace.rootPath);
  const matches = repo.findGraphNodes(input.symbolOrPath, 200);
  const symbolMatches = matches.filter((node) => node.type === "symbol");
  const rankedSymbols = symbolMatches
    .map((node) => ({
      node,
      lowered: rankRules.isLowered(String(metadata(node).filePath ?? metadata(node).path ?? "")),
      // Constructions and calls, plus subclasses: how much the symbol is used.
      callers:
        repo.symbolEdges([String(node.id)], "calls", "in", 0).total +
        repo.symbolEdges([String(node.id)], "extends", "in", 0).total +
        repo.symbolEdges([String(node.id)], "implements", "in", 0).total,
      test: isTestPath(String(metadata(node).filePath ?? "")),
    }))
    .sort(
      (a, b) =>
        Number(a.lowered) - Number(b.lowered) ||
        Number(a.test) - Number(b.test) ||
        b.callers - a.callers ||
        String(metadata(a.node).filePath ?? "").localeCompare(
          String(metadata(b.node).filePath ?? ""),
        ),
    );
  const symbol = rankedSymbols[0]?.node;
  const seedId = symbol ? String(symbol.id) : matches[0] ? String(matches[0].id) : undefined;
  const neighbors = seedId
    ? await repo.graphNeighbors(seedId, input.hops ?? 1, Math.min(limit * 3, 200))
    : { nodes: [], edges: [] };

  // With lowered paths, read more edges than `limit`, so lowered callers sunk to the end leave
  // room for normal ones past the first `limit` rows.
  const edgeLimit = rankRules.empty ? limit : Math.min(limit * 4, 1000);
  const callerEdges = symbol
    ? repo.symbolEdges([String(symbol.id)], "calls", "in", edgeLimit)
    : { total: 0, edges: [] };
  const calleeEdges = symbol
    ? repo.symbolEdges([String(symbol.id)], "calls", "out", edgeLimit)
    : { total: 0, edges: [] };
  // Inheritance: what the symbol extends/implements, and what extends or
  // implements it.
  const inheritance = (direction: "in" | "out") =>
    symbol
      ? (["extends", "implements"] as const).flatMap((relation) =>
          repo
            .symbolEdges([String(symbol.id)], relation, direction, limit)
            .edges.filter((entry) => entry.node.type === "symbol")
            .map((entry) => ({ relation, node: entry.node })),
        )
      : [];
  const supertypeEdges = inheritance("out");
  const subtypeEdges = inheritance("in");

  const referencedChunkIds = [
    ...new Set(
      [
        ...neighbors.nodes,
        ...callerEdges.edges.map((entry) => entry.node),
        ...calleeEdges.edges.map((entry) => entry.node),
        ...supertypeEdges.map((entry) => entry.node),
        ...subtypeEdges.map((entry) => entry.node),
        ...(symbol ? [symbol] : []),
        // Other definitions, so they can be listed with their lines.
        ...rankedSymbols.slice(1, MAX_OTHER_DEFINITIONS + 1).map((entry) => entry.node),
      ]
        .filter((node) => node.type === "symbol")
        .map((node) => node.ref_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const chunkRows: Array<Record<string, unknown>> = [];
  for (let index = 0; index < referencedChunkIds.length; index += 500) {
    const batch = referencedChunkIds.slice(index, index + 500);
    chunkRows.push(
      ...(await repo.queryRaw(
        `SELECT chunks.id, chunks.content, chunks.heading, chunks.metadata, documents.path
     FROM chunks
     INNER JOIN documents ON documents.id = chunks.document_id
     WHERE chunks.id IN (${batch.map(() => "?").join(",")})`,
        batch,
      )),
    );
  }
  const chunksById = new Map(chunkRows.map((row) => [String(row.id), row]));

  const describeSymbol = (
    node: Record<string, unknown>,
    includeSnippet = true,
  ): CodeSymbolContext => {
    const meta = metadata(node);
    const chunk = chunksById.get(String(node.ref_id ?? ""));
    const chunkMeta = parseJson(chunk?.metadata);
    const result: CodeSymbolContext = { symbol: String(node.label), label: String(node.label) };
    const filePath = meta.filePath ?? chunk?.path;
    if (typeof filePath === "string") result.path = filePath;
    // A symbol split over several chunks keeps its whole range in
    // symbolStartLine/symbolEndLine; startLine/endLine are the chunk's own.
    const startLine = chunkMeta.symbolStartLine ?? chunkMeta.startLine ?? meta.startLine;
    const endLine = chunkMeta.symbolEndLine ?? chunkMeta.endLine ?? meta.endLine;
    if (typeof startLine === "number") result.startLine = startLine;
    if (typeof endLine === "number") result.endLine = endLine;
    if (includeSnippet && typeof chunk?.content === "string")
      result.snippet = String(chunk.content);
    return result;
  };

  // A file node calls when its top-level code (statements outside any
  // function, test callbacks) makes the call.
  const describeModule = (node: Record<string, unknown>): CodeSymbolContext => ({
    symbol: String(node.label),
    label: MODULE_CALLER_LABEL,
    path: String(metadata(node).path ?? node.label),
    scope: "module",
  });

  const pathOf = (entry: { path?: string }) => entry.path;
  const raw: CodeContextResult = {
    symbol: symbol ? describeSymbol(symbol) : undefined,
    callers: callerEdges.edges
      .filter((entry) => entry.node.type === "symbol" || entry.node.type === "file")
      .map((entry) => {
        const caller =
          entry.node.type === "file"
            ? describeModule(entry.node)
            : describeSymbol(entry.node, false);
        const overloads = (entry.edge.metadata as { overloads?: unknown } | undefined)?.overloads;
        if (typeof overloads === "number" && overloads > 1) caller.overloads = overloads;
        return caller;
      }),
    callees: calleeEdges.edges
      .filter((entry) => entry.node.type === "symbol")
      .map((entry) => describeSymbol(entry.node, false)),
    files: neighbors.nodes
      .filter((node) => node.type === "file")
      .map((node) => ({ path: String(node.label) })),
    relatedChunks: neighbors.nodes
      .filter((node) => node.type === "symbol")
      .flatMap((node) => {
        const chunk = chunksById.get(String(node.ref_id ?? ""));
        if (!chunk) return [];
        const meta = parseJson(chunk.metadata);
        return [
          {
            path: String(chunk.path),
            startLine: typeof meta.startLine === "number" ? meta.startLine : undefined,
            endLine: typeof meta.endLine === "number" ? meta.endLine : undefined,
            heading: chunk.heading ? String(chunk.heading) : undefined,
            snippet: String(chunk.content),
          },
        ];
      }),
  };
  // Lowered paths come after the others in every list (each list keeps its order otherwise), so
  // the token budget below drops them first.
  raw.callers = sinkLowered(raw.callers, rankRules, pathOf);
  raw.callees = sinkLowered(raw.callees, rankRules, pathOf);
  raw.files = sinkLowered(raw.files, rankRules, pathOf);
  raw.relatedChunks = sinkLowered(raw.relatedChunks, rankRules, pathOf);
  const otherDefinitions = rankedSymbols.slice(1).map(({ node }) => {
    const described = describeSymbol(node, false);
    return {
      label: described.label,
      path: described.path,
      startLine: described.startLine,
      endLine: described.endLine,
    };
  });

  const maxTokens = input.maxTokens ?? 4000;
  const selected: CodeContextResult = { files: [], callers: [], callees: [], relatedChunks: [] };
  if (symbol) {
    selected.totalCallers = callerEdges.total;
    selected.totalCallees = calleeEdges.total;
  }
  if (otherDefinitions.length > 0) {
    selected.otherDefinitions = otherDefinitions.slice(0, MAX_OTHER_DEFINITIONS);
    // The lookup above stops at 200; count past it so the total is not capped.
    selected.definitionCount =
      matches.length < 200
        ? rankedSymbols.length
        : repo.findGraphNodes(input.symbolOrPath, 100_000).filter((node) => node.type === "symbol")
            .length;
  }
  const describeRelated = (entry: {
    relation: InheritanceRelation;
    node: Record<string, unknown>;
  }) => ({
    ...describeSymbol(entry.node, false),
    relation: entry.relation,
  });
  if (supertypeEdges.length > 0) selected.supertypes = supertypeEdges.map(describeRelated);
  if (subtypeEdges.length > 0) selected.subtypes = subtypeEdges.map(describeRelated);
  let usedTokens = countTokens(JSON.stringify(selected));
  // `limit` caps the total number of records (symbol, callers, callees,
  // files, chunks). Callers and callees are taken in turn so neither
  // direction is starved by the other.
  let selectedCount = 0;
  const fits = (item: unknown): boolean => {
    if (selectedCount >= limit || usedTokens >= maxTokens) return false;
    const tokens = countTokens(JSON.stringify(item));
    if (usedTokens + tokens > maxTokens) return false;
    usedTokens += tokens;
    selectedCount += 1;
    return true;
  };
  const take = <T>(items: T[]): T[] => items.filter((item) => fits(item));

  if (raw.symbol) {
    const budgetedSymbol = {
      ...raw.symbol,
      snippet: truncateToTokenLimit(
        raw.symbol.snippet ?? "",
        Math.max(50, Math.floor(maxTokens / 2)),
      ),
    };
    const symbolTokens = countTokens(JSON.stringify(budgetedSymbol));
    selected.symbol =
      symbolTokens + usedTokens <= maxTokens
        ? budgetedSymbol
        : {
            ...budgetedSymbol,
            snippet: truncateToTokenLimit(
              budgetedSymbol.snippet,
              Math.max(0, maxTokens - usedTokens - 40),
            ),
          };
    usedTokens += countTokens(JSON.stringify(selected.symbol));
    selectedCount += 1;
  }
  for (let index = 0; index < Math.max(raw.callers.length, raw.callees.length); index++) {
    const caller = raw.callers[index];
    if (caller && fits(caller)) selected.callers.push(caller);
    const callee = raw.callees[index];
    if (callee && fits(callee)) selected.callees.push(callee);
  }
  selected.files = take(raw.files);
  selected.relatedChunks = take(raw.relatedChunks);
  return selected;
}

export interface SymbolCard {
  /** Human-readable card: location, callers/callees with call-site lines,
   *  other definitions, then the definition's numbered source. */
  text: string;
  symbol: CodeSymbolContext;
  /** `callLine` is the first call site; top-level code (scope "module") can
   *  call several times and lists every line in `callLines`. */
  callers: Array<CodeSymbolContext & { callLine?: number; callLines?: number[] }>;
  callees: CodeSymbolContext[];
  totalCallers: number;
  totalCallees: number;
  /** What the symbol extends or implements, and what extends or implements it. */
  supertypes: Array<CodeSymbolContext & { relation: InheritanceRelation }>;
  subtypes: Array<CodeSymbolContext & { relation: InheritanceRelation }>;
  /** Path and line range of the definition shown, for de-duplication. */
  definition: { path: string; startLine?: number; endLine?: number };
  /** Other symbols the reference matches (overloads, same name in other
   *  files or types), at most 20; `definitionCount` counts all of them,
   *  the one shown included. */
  otherDefinitions: NonNullable<CodeContextResult["otherDefinitions"]>;
  definitionCount: number;
}

const SYMBOL_LIST_LIMIT = 60;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Last segment of a qualified label: `Scene.render` → `render`. */
export function shortName(label: string): string {
  const parts = label.split(/::|\.|#/);
  return parts[parts.length - 1] || label;
}

function callPattern(name: string): RegExp {
  return new RegExp(`(^|[^\\w$])${escapeRegExp(name)}\\s*(<[^>()]*>\\s*)?\\(`);
}

/** A whole-line comment (`//`, `/*`, `*`, `#`), which can name a function without calling it. */
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#(?!\[))/;

/** A line that declares `name` (`def name(`, `fn name(`, `func (r T) name(`, ...),
 *  which matches the call pattern but is not a call. */
function definitionPattern(name: string): RegExp {
  return new RegExp(
    `\\b(def|fn|func(\\s*\\([^)]*\\))?|function\\*?|fun|sub)\\s+${escapeRegExp(name)}\\s*[<([]`,
  );
}

/** First line in `[start, end]` that calls `name`, else undefined. A recursive
 *  function's own declaration line is skipped, so its self-call is shown. */
export function findCallLine(
  lines: string[] | null,
  name: string,
  start?: number,
  end?: number,
): number | undefined {
  if (!lines || !start) return undefined;
  const pattern = callPattern(name);
  const definition = definitionPattern(name);
  const last = Math.min(lines.length, end && end >= start ? end : start);
  for (let line = start; line <= last; line++) {
    const text = lines[line - 1] ?? "";
    if (pattern.test(text) && !definition.test(text) && !COMMENT_LINE.test(text)) return line;
  }
  return undefined;
}

/** Every line of a file that calls `name` outside the given symbol ranges
 *  (those calls belong to the symbols). */
function findModuleCallLines(
  lines: string[] | null,
  name: string,
  symbolRanges: Array<{ startLine?: number; endLine?: number }>,
): number[] {
  if (!lines) return [];
  const pattern = callPattern(name);
  const inSymbol = (line: number) =>
    symbolRanges.some(
      (range) =>
        range.startLine !== undefined &&
        range.endLine !== undefined &&
        line >= range.startLine &&
        line <= range.endLine,
    );
  const found: number[] = [];
  for (let line = 1; line <= lines.length; line++) {
    const text = lines[line - 1] ?? "";
    if (pattern.test(text) && !COMMENT_LINE.test(text) && !inSymbol(line)) found.push(line);
  }
  return found;
}

/**
 * The one-call answer to "what is X, who calls it, what does it call": a
 * compact card for the symbol a reference names (label, qualified label,
 * or `path#symbol`), or null when no symbol matches. Call-site lines and
 * source are read from the files on disk; a file that no longer matches the
 * index keeps the indexed line numbers and shows no source.
 */
export async function symbolCard(input: {
  workspaceId: string;
  reference: string;
  maxTokens: number;
  readLines: (relativePath: string) => string[] | null;
  /** Most callers and callees to list (default 60). */
  listLimit?: number;
  /** A bare name that matches no symbol label but several members
   *  (`Validate` -> `A::Validate`, `B::Validate`, ...) gets no card when more
   *  than this many match: such a common word says too little to pick one. */
  maxMemberMatches?: number;
  /** Append the definition's numbered source (default true). */
  includeSource?: boolean;
}): Promise<SymbolCard | null> {
  const listLimit = Math.max(1, Math.min(200, input.listLimit ?? SYMBOL_LIST_LIMIT));
  const context = await codeContext({
    workspaceId: input.workspaceId,
    symbolOrPath: input.reference,
    hops: 1,
    limit: listLimit * 2 + 1,
    maxTokens: 1_000_000,
  });
  const symbol = context.symbol;
  if (!symbol?.path) return null;
  const definitionCount = context.definitionCount ?? 1;
  const memberMatch =
    /^[A-Za-z_$][\w$]*$/.test(input.reference) && symbol.label !== input.reference;
  if (
    memberMatch &&
    input.maxMemberMatches !== undefined &&
    definitionCount > input.maxMemberMatches
  ) {
    return null;
  }

  const name = shortName(symbol.label);
  type CardCaller = SymbolCard["callers"][number];
  const callers = context.callers.slice(0, listLimit).map((caller): CardCaller => {
    if (caller.scope === "module") {
      const callLines = caller.path
        ? findModuleCallLines(input.readLines(caller.path), name, [
            ...context.callers.filter((other) => other.path === caller.path),
            ...(symbol.path === caller.path ? [symbol] : []),
          ])
        : [];
      return { ...caller, callLine: callLines[0], callLines };
    }
    return {
      ...caller,
      callLine: caller.path
        ? findCallLine(input.readLines(caller.path), name, caller.startLine, caller.endLine)
        : undefined,
    };
  });
  const callees = context.callees.slice(0, listLimit);
  const totalCallers = context.totalCallers ?? callers.length;
  const totalCallees = context.totalCallees ?? callees.length;
  const location = (entry: { path?: string; startLine?: number }, line?: number) =>
    `${entry.path ?? "?"}:${line ?? entry.startLine ?? "?"}`;
  const range =
    symbol.startLine && symbol.endLine && symbol.endLine !== symbol.startLine
      ? `${symbol.startLine}-${symbol.endLine}`
      : String(symbol.startLine ?? "?");

  const head: string[] = [`[symbol: ${symbol.label} | ${symbol.path}:${range}]`];
  // Several symbols share the name: say so before anything else, and list
  // each with its location, so the reader never mistakes the one shown for
  // the only one.
  const others = context.otherDefinitions ?? [];
  const overloads = others.filter(
    (entry) => entry.label === symbol.label && entry.path === symbol.path,
  );
  if (others.length > 0) {
    head.push(
      `Ambiguous: ${definitionCount} symbols match "${input.reference}". Shown: the first by file not lowered in .openezignore, non-test file, most callers, then path. Others (ask for path:line):`,
    );
    for (const entry of others) {
      const span =
        entry.startLine && entry.endLine && entry.endLine !== entry.startLine
          ? `${entry.startLine}-${entry.endLine}`
          : String(entry.startLine ?? "?");
      const overload = overloads.includes(entry) ? " (overload)" : "";
      head.push(`- ${entry.path ?? "?"}:${span} ${entry.label ?? name}${overload}`);
    }
    if (definitionCount > others.length + 1) {
      head.push(`- … ${definitionCount - others.length - 1} more`);
    }
    if (overloads.length > 0) {
      head.push(
        isArityOverloadPath(symbol.path ?? "")
          ? "Calls are linked to every overload whose parameter count fits; a caller marked (fits N overloads) may call another of them."
          : "Calls to an overloaded name are not linked to one overload, so callers can be missing.",
      );
    }
  }
  const listLine = (title: string, shown: number, total: number) =>
    shown < total ? `${title} (${shown} of ${total}):` : `${title} (${total}):`;
  if (totalCallers > 0) {
    head.push(listLine("Callers", callers.length, totalCallers));
    for (const caller of callers)
      head.push(
        (caller.callLines && caller.callLines.length > 1
          ? `- ${caller.path}:${caller.callLines.join(",")} ${caller.label}`
          : `- ${location(caller, caller.callLine)} ${caller.label}`) +
          (caller.overloads ? ` (fits ${caller.overloads} overloads)` : ""),
      );
  } else {
    head.push("Callers: none found in the index.");
  }
  if (totalCallees > 0) {
    head.push(listLine("Calls", callees.length, totalCallees));
    for (const callee of callees) head.push(`- ${location(callee)} ${callee.label}`);
  }
  const supertypes = context.supertypes ?? [];
  const subtypes = (context.subtypes ?? []).slice(0, listLimit);
  for (const relation of ["extends", "implements"] as const) {
    const named = supertypes.filter((entry) => entry.relation === relation);
    if (named.length > 0)
      head.push(
        `${relation === "extends" ? "Extends" : "Implements"}: ${named
          .map((entry) => `${entry.label} (${location(entry)})`)
          .join(", ")}`,
      );
  }
  if (subtypes.length > 0) {
    head.push(`Extended or implemented by (${subtypes.length}):`);
    for (const entry of subtypes)
      head.push(`- ${location(entry)} ${entry.label} (${entry.relation})`);
  }

  let text = head.join("\n");
  let usedTokens = countTokens(text);
  const fileLines = input.includeSource === false ? null : input.readLines(symbol.path);
  if (fileLines && symbol.startLine) {
    const end = Math.min(fileLines.length, symbol.endLine ?? symbol.startLine);
    const source = fileLines.slice(symbol.startLine - 1, end);
    // The indexed chunk (possibly one part of a split symbol) must still be in
    // the file's range for the symbol, or the line numbers would be wrong.
    const indexed = context.symbol?.snippet?.trim() ?? "";
    const matches = indexed.length > 0 && source.join("\n").includes(indexed);
    if (matches && source.length > 0) {
      const shown: string[] = [];
      for (let index = 0; index < source.length; index++) {
        const line = `${symbol.startLine + index}\t${source[index]}`;
        const tokens = countTokens(line) + 1;
        if (usedTokens + tokens > input.maxTokens - 20) {
          shown.push(
            `… ${source.length - index} more lines: read ${symbol.path}:${symbol.startLine + index}-${end}`,
          );
          break;
        }
        shown.push(line);
        usedTokens += tokens;
      }
      text += `\nSource:\n${shown.join("\n")}`;
    }
  }

  return {
    text,
    symbol: { ...symbol, snippet: undefined },
    callers,
    callees,
    totalCallers,
    totalCallees,
    supertypes,
    subtypes,
    definition: { path: symbol.path, startLine: symbol.startLine, endLine: symbol.endLine },
    otherDefinitions: others,
    definitionCount,
  };
}
