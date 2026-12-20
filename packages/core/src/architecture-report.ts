import { createRegistryRepository, createWorkspaceRepository } from "@openez-graph/db";

import {
  analyzeArchitecture,
  type ArchitectureAnalysis,
  type ClusterAnalysis,
  type ClusterDependency,
  type EntryPoint,
  type FileRank,
  type SymbolRank,
} from "./architecture-analysis";

export const ARCHITECTURE_REPORT_DEFAULT_LIMIT = 8;
export const ARCHITECTURE_REPORT_MAX_LIMIT = 30;

export interface ArchitectureReportSymbol {
  label: string;
  path: string;
  line?: number;
  kind?: string;
  fanIn: number;
  fanOut: number;
  /** Sampled betweenness relative to the highest in the repository (0-1). */
  bridge?: number;
  cluster?: string;
}

export interface ArchitectureReport {
  workspaceId: string;
  workspaceName: string;
  summary: ArchitectureAnalysis["summary"];
  clusters: ClusterAnalysis[];
  /** Clusters beyond the limit, folded into one line. */
  moreClusters?: { clusters: number; files: number };
  /** Non-test code files with no import or call link to another non-test file. */
  unclustered?: ArchitectureAnalysis["unclustered"];
  centralSymbols: ArchitectureReportSymbol[];
  bridgeSymbols: ArchitectureReportSymbol[];
  hubFiles: FileRank[];
  entryPoints: EntryPoint[];
  dependencies: ClusterDependency[];
  hint: string;
  /** True when the analysis came from this process's cache for the same graph. */
  cached: boolean;
}

const REPORT_HINT =
  "Clusters group files that import or call each other, named by their main directory. Ask code_query about a listed symbol or path for its code, callers and callees.";
const EMPTY_HINT =
  "The graph is empty. Index the project first ('openez index'), or check that it holds supported source files.";

/** One analysis per workspace, reused while its graph is unchanged. */
const analysisCache = new Map<string, { key: string; analysis: ArchitectureAnalysis }>();

export function clearArchitectureReportCache(): void {
  analysisCache.clear();
}

/** Longest label or path a report repeats; generated names can run to thousands of characters. */
const MAX_TEXT = 160;

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

function toReportSymbol(
  rank: SymbolRank,
  lines: Map<string, number>,
  withBridge: boolean,
): ArchitectureReportSymbol {
  const line = lines.get(rank.id);
  return {
    label: clip(rank.label),
    path: clip(rank.path),
    ...(line !== undefined ? { line } : {}),
    ...(rank.kind ? { kind: rank.kind } : {}),
    fanIn: rank.fanIn,
    fanOut: rank.fanOut,
    ...(withBridge ? { bridge: rank.bridge } : {}),
    ...(rank.cluster ? { cluster: rank.cluster } : {}),
  };
}

/**
 * Architecture overview of one workspace for an agent new to it: clusters of files
 * that depend on each other, the most connected and bridging symbols, hub files,
 * entry points and the heaviest dependencies between clusters. Every list is cut to
 * `limit` (bridges and hub files to half of it), so the answer stays small.
 * The caller makes sure the graph is built (`ensureGraphReady`).
 */
export async function architectureReport(input: {
  workspaceId: string;
  limit?: number;
}): Promise<ArchitectureReport> {
  const registry = createRegistryRepository();
  const workspace = await registry.getWorkspace(input.workspaceId);
  if (!workspace) throw new Error(`Workspace '${input.workspaceId}' not found`);
  const repo = createWorkspaceRepository(workspace.rootPath);

  // The root path is part of the key: one process can see two registries (or a
  // re-registered folder) that reuse a workspace id.
  const key = [
    workspace.rootPath,
    workspace.graphGeneration,
    workspace.lastGraphBuiltAt ?? "",
    await repo.getNodeCount(),
    await repo.getEdgeCount(),
  ].join(":");
  const cachedEntry = analysisCache.get(workspace.id);
  const cached = cachedEntry?.key === key;
  const analysis = cached
    ? cachedEntry!.analysis
    : analyzeArchitecture(repo.loadArchitectureGraph());
  if (!cached) analysisCache.set(workspace.id, { key, analysis });

  const limit = Math.max(
    1,
    Math.min(
      ARCHITECTURE_REPORT_MAX_LIMIT,
      Math.floor(input.limit ?? ARCHITECTURE_REPORT_DEFAULT_LIMIT),
    ),
  );
  const half = Math.max(1, Math.ceil(limit / 2));

  const central = analysis.centralSymbols.slice(0, limit);
  const centralIds = new Set(central.map((symbol) => symbol.id));
  const bridges = analysis.bridgeSymbols
    .filter((symbol) => !centralIds.has(symbol.id))
    .slice(0, half);
  const lines = repo.symbolStartLines([...central, ...bridges].map((symbol) => symbol.id));

  const clusters = analysis.clusters.slice(0, limit).map((cluster) => ({
    ...cluster,
    name: clip(cluster.name),
    keySymbols: cluster.keySymbols.map(clip),
  }));
  const rest = analysis.clusters.slice(limit);
  const report: ArchitectureReport = {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    summary: analysis.summary,
    clusters,
    ...(rest.length > 0
      ? {
          moreClusters: {
            clusters: rest.length,
            files: rest.reduce((sum, cluster) => sum + cluster.files, 0),
          },
        }
      : {}),
    ...(analysis.unclustered.files > 0 ? { unclustered: analysis.unclustered } : {}),
    centralSymbols: central.map((symbol) => toReportSymbol(symbol, lines, false)),
    bridgeSymbols: bridges.map((symbol) => toReportSymbol(symbol, lines, true)),
    hubFiles: analysis.hubFiles.slice(0, half),
    entryPoints: analysis.entryPoints.slice(0, limit),
    dependencies: analysis.dependencies.slice(0, limit),
    hint: analysis.summary.codeFiles === 0 ? EMPTY_HINT : REPORT_HINT,
    cached,
  };
  return report;
}

function where(symbol: ArchitectureReportSymbol): string {
  return symbol.line !== undefined ? `${symbol.path}:${symbol.line}` : symbol.path;
}

function tag(cluster: string | undefined): string {
  return cluster ? ` [${cluster}]` : "";
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** Plain-text rendering of a report for the terminal. */
export function formatArchitectureReport(report: ArchitectureReport): string {
  const { summary } = report;
  const lines: string[] = [];
  lines.push(
    `Architecture of ${report.workspaceName}: ${plural(summary.files, "file")} (${summary.codeFiles} code, ${summary.testFiles} test), ${plural(summary.symbols, "symbol")}, ${plural(summary.clusters, "cluster")}.`,
  );
  if (summary.codeFiles === 0) {
    lines.push(report.hint);
    return lines.join("\n");
  }
  if (summary.languages.length > 0) {
    lines.push(
      `Languages: ${summary.languages.map((entry) => `${entry.language} ${entry.files}`).join(", ")}.`,
    );
  }
  const edges = summary.edges;
  lines.push(
    `Edges: ${edges.imports} imports, ${edges.calls} calls, ${edges.extends} extends, ${edges.implements} implements.`,
  );

  if (report.clusters.length > 0) {
    lines.push("", "Clusters (largest first):");
    for (const cluster of report.clusters) {
      const parts = [
        `${plural(cluster.files, "file")}${cluster.testFiles > 0 ? ` (+${cluster.testFiles} test)` : ""}, ${plural(cluster.symbols, "symbol")}, cohesion ${cluster.cohesion}`,
      ];
      if (cluster.directories.length > 1 || cluster.directories[0]?.path !== cluster.name) {
        parts.push(
          `dirs ${cluster.directories.map((dir) => `${dir.path} (${dir.files})`).join(", ")}`,
        );
      }
      if (cluster.hubFile) parts.push(`hub ${cluster.hubFile}`);
      if (cluster.keySymbols.length > 0) parts.push(`key ${cluster.keySymbols.join(", ")}`);
      lines.push(`${cluster.id} ${cluster.name}: ${parts.join("; ")}`);
    }
    if (report.moreClusters) {
      lines.push(
        `… ${plural(report.moreClusters.clusters, "more cluster")} with ${plural(report.moreClusters.files, "file")}`,
      );
    }
  }
  if (report.unclustered) {
    const dirs = report.unclustered.directories.map((dir) => dir.path).join(", ");
    lines.push(
      `Unclustered: ${plural(report.unclustered.files, "file")} with no import or call link${dirs ? ` (${dirs})` : ""}.`,
    );
  }

  if (report.centralSymbols.length > 0) {
    lines.push("", "Most connected symbols (callers in / callees out):");
    for (const symbol of report.centralSymbols) {
      lines.push(
        `- ${symbol.label} ${where(symbol)} in ${symbol.fanIn} out ${symbol.fanOut}${tag(symbol.cluster)}`,
      );
    }
  }
  if (report.bridgeSymbols.length > 0) {
    lines.push("", "Bridge symbols (on many call paths):");
    for (const symbol of report.bridgeSymbols) {
      lines.push(
        `- ${symbol.label} ${where(symbol)} bridge ${symbol.bridge}${tag(symbol.cluster)}`,
      );
    }
  }
  if (report.hubFiles.length > 0) {
    lines.push("", "Hub files:");
    for (const file of report.hubFiles) {
      lines.push(
        `- ${file.path}: used by ${plural(file.importedBy, "file")}, uses ${file.dependsOn}${tag(file.cluster)}`,
      );
    }
  }
  if (report.entryPoints.length > 0) {
    lines.push("", "Entry points:");
    for (const entry of report.entryPoints) {
      lines.push(
        `- ${entry.path}: reaches ${plural(entry.reach, "file")} (${entry.reason})${tag(entry.cluster)}`,
      );
    }
  }
  if (report.dependencies.length > 0) {
    lines.push("", "Dependencies between clusters:");
    for (const dependency of report.dependencies) {
      lines.push(
        `- ${dependency.from} -> ${dependency.to}: ${dependency.imports} imports, ${dependency.calls} calls`,
      );
    }
  }
  return lines.join("\n");
}
