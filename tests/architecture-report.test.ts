import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createMcpServer } from "../apps/mcp/src/mcp-core";
import {
  analyzeArchitecture,
  louvainCommunities,
  sampledBetweenness,
  type AnalysisInput,
} from "../packages/core/src/architecture-analysis";
import {
  architectureReport,
  clearArchitectureReportCache,
  formatArchitectureReport,
} from "../packages/core/src/architecture-report";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady, indexWorkspace } from "../packages/indexer/src";

const CLI = path.resolve(import.meta.dir, "../apps/cli/src/cli.ts");

/** Undirected adjacency from an edge list. */
function adjacency(count: number, edges: Array<[number, number]>): Array<Map<number, number>> {
  const lists = Array.from({ length: count }, () => new Map<number, number>());
  for (const [a, b] of edges) {
    lists[a]!.set(b, 1);
    lists[b]!.set(a, 1);
  }
  return lists;
}

describe("architecture analysis", () => {
  it("splits two cliques joined by one edge into two communities", () => {
    const edges: Array<[number, number]> = [];
    for (const group of [
      [0, 1, 2, 3],
      [4, 5, 6, 7],
    ]) {
      for (let i = 0; i < group.length; i++)
        for (let j = i + 1; j < group.length; j++) edges.push([group[i]!, group[j]!]);
    }
    edges.push([3, 4]);
    const membership = louvainCommunities(adjacency(8, edges));
    expect(new Set(membership.slice(0, 4)).size).toBe(1);
    expect(new Set(membership.slice(4)).size).toBe(1);
    expect(membership[0]).not.toBe(membership[4]);
    // Deterministic: the same graph gives the same answer.
    expect(louvainCommunities(adjacency(8, edges))).toEqual(membership);
  });

  it("ranks the middle of a chain highest for betweenness", () => {
    // 0 -> 1 -> 2 -> 3 -> 4
    const out = [new Set([1]), new Set([2]), new Set([3]), new Set([4]), new Set<number>()];
    const scores = sampledBetweenness(out, 64);
    expect(scores[2]).toBeGreaterThan(scores[1]!);
    expect(scores[2]).toBeGreaterThan(scores[3]!);
    expect(scores[0]).toBe(0);
    expect(scores[4]).toBe(0);
  });

  function sampleGraph(): AnalysisInput {
    const files = [
      "src/app/main.ts",
      "src/app/routes.ts",
      "src/db/client.ts",
      "src/db/query.ts",
      "src/db/schema.ts",
      "tests/db.test.ts",
      "docs/guide.md",
      "src/lonely.ts",
    ].map((filePath, index) => ({ id: `f${index}`, path: filePath, language: "typescript" }));
    const symbol = (id: string, label: string, filePath: string) => ({
      id,
      label,
      filePath,
      kind: "function",
    });
    const symbols = [
      symbol("s-main", "main", "src/app/main.ts"),
      symbol("s-route", "handleRoute", "src/app/routes.ts"),
      symbol("s-connect", "connect", "src/db/client.ts"),
      symbol("s-run", "runQuery", "src/db/query.ts"),
      symbol("s-table", "table", "src/db/schema.ts"),
      symbol("s-test", "testQuery", "tests/db.test.ts"),
      symbol("s-lonely", "lonely", "src/lonely.ts"),
    ];
    const edge = (from: string, to: string, type: string) => ({ from, to, type });
    const edges = [
      edge("f0", "f1", "imports"),
      edge("f1", "f3", "imports"),
      edge("f3", "f2", "imports"),
      edge("f3", "f4", "imports"),
      edge("f2", "f4", "imports"),
      edge("s-main", "s-route", "calls"),
      edge("s-route", "s-run", "calls"),
      edge("s-run", "s-connect", "calls"),
      edge("s-run", "s-table", "calls"),
      edge("s-connect", "s-table", "calls"),
      // Test edges must not change the structure.
      edge("f5", "f3", "imports"),
      edge("f5", "f2", "imports"),
      edge("s-test", "s-run", "calls"),
      edge("s-test", "s-connect", "calls"),
    ];
    return { files, symbols, edges };
  }

  it("clusters files by links, names them by directory and keeps tests out", () => {
    const analysis = analyzeArchitecture(sampleGraph());
    expect(analysis.summary).toMatchObject({
      files: 8,
      codeFiles: 7,
      testFiles: 1,
      symbols: 7,
      edges: { imports: 7, calls: 7, extends: 0, implements: 0 },
    });
    const byName = new Map(analysis.clusters.map((cluster) => [cluster.name, cluster]));
    expect([...byName.keys()].sort()).toEqual(["src/app", "src/db"]);
    expect(byName.get("src/db")).toMatchObject({ files: 3, testFiles: 1 });
    expect(byName.get("src/app")).toMatchObject({ files: 2, testFiles: 0 });
    expect(analysis.unclustered).toEqual({
      files: 1,
      directories: [{ path: "src", files: 1 }],
    });

    // runQuery is the busiest production symbol; the test caller does not count.
    expect(analysis.centralSymbols[0]).toMatchObject({ label: "runQuery", fanIn: 1, fanOut: 2 });
    expect(analysis.centralSymbols.map((symbol) => symbol.label)).not.toContain("testQuery");
    // runQuery sits on 4 shortest call paths, handleRoute on 3.
    expect(analysis.bridgeSymbols.map((symbol) => symbol.label).slice(0, 2)).toEqual([
      "runQuery",
      "handleRoute",
    ]);
    expect(analysis.bridgeSymbols[0]!.bridge).toBe(1);

    expect(analysis.hubFiles[0]).toMatchObject({ path: "src/db/schema.ts", importedBy: 2 });
    expect(analysis.entryPoints[0]).toMatchObject({
      path: "src/app/main.ts",
      reach: 4,
      reason: "defines main",
    });
    const app = byName.get("src/app")!.id;
    const db = byName.get("src/db")!.id;
    expect(analysis.dependencies).toEqual([{ from: app, to: db, imports: 1, calls: 1 }]);
  });

  it("names a cluster with no majority directory for its largest directories", () => {
    const analysis = analyzeArchitecture({
      files: [
        { id: "a", path: "a/x.ts", language: "typescript" },
        { id: "b", path: "b/y.ts", language: "typescript" },
      ],
      symbols: [],
      edges: [{ from: "a", to: "b", type: "imports" }],
    });
    expect(analysis.clusters.map((cluster) => cluster.name)).toEqual(["mixed: a, b"]);
  });

  it("returns an empty analysis for an empty graph", () => {
    const analysis = analyzeArchitecture({ files: [], symbols: [], edges: [] });
    expect(analysis.clusters).toEqual([]);
    expect(analysis.summary.codeFiles).toBe(0);
  });
});

describe("architecture report on an indexed workspace", () => {
  let tempRoot: string;
  let workspaceRoot: string;
  const originalRegistryDbPath = process.env.AI_MEMORY_REGISTRY_DB_PATH;

  function write(relative: string, content: string) {
    const target = path.join(workspaceRoot, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }

  beforeEach(async () => {
    closeRegistryDb();
    closeAllWorkspaceDbs();
    clearArchitectureReportCache();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-arch-"));
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempRoot, "registry.sqlite");
    process.env.EMBEDDING_PROVIDER = "none";
    workspaceRoot = path.join(tempRoot, "workspace");
    write(
      "src/billing/money.ts",
      "export function roundCents(n: number) {\n  return Math.round(n);\n}\n",
    );
    write(
      "src/billing/invoice.ts",
      'import { roundCents } from "./money";\n\nexport function invoiceTotal(a: number) {\n  return roundCents(a);\n}\n',
    );
    write(
      "src/billing/tax.ts",
      'import { roundCents } from "./money";\n\nexport function tax(a: number) {\n  return roundCents(a * 0.1);\n}\n',
    );
    write(
      "src/cli/main.ts",
      'import { invoiceTotal } from "../billing/invoice";\nimport { tax } from "../billing/tax";\n\nexport function main() {\n  return invoiceTotal(3) + tax(3);\n}\n',
    );
    const workspace = await createRegistryRepository().createWorkspace({
      id: "arch",
      name: "arch",
      rootPath: workspaceRoot,
    });
    await indexWorkspace({ workspaceId: workspace.id, mode: "full" });
    await ensureGraphReady(workspace.id);
  });

  afterEach(() => {
    closeAllWorkspaceDbs();
    closeRegistryDb();
    clearArchitectureReportCache();
    if (originalRegistryDbPath === undefined) delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
    else process.env.AI_MEMORY_REGISTRY_DB_PATH = originalRegistryDbPath;
    delete process.env.EMBEDDING_PROVIDER;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("reports clusters, central symbols with lines and entry points, and caches per graph", async () => {
    const report = await architectureReport({ workspaceId: "arch" });
    expect(report.cached).toBe(false);
    expect(report.summary.codeFiles).toBe(4);
    expect(report.clusters.length).toBeGreaterThan(0);
    expect(report.clusters.map((cluster) => cluster.name)).toContain("src/billing");
    const roundCents = report.centralSymbols.find((symbol) => symbol.label === "roundCents");
    expect(roundCents).toMatchObject({ path: "src/billing/money.ts", line: 1, fanIn: 2 });
    expect(report.entryPoints[0]).toMatchObject({ path: "src/cli/main.ts" });
    expect(report.hubFiles[0]).toMatchObject({ path: "src/billing/money.ts", importedBy: 2 });

    const text = formatArchitectureReport(report);
    expect(text).toContain("Architecture of arch: 4 files");
    expect(text).toContain("roundCents src/billing/money.ts:1");

    const again = await architectureReport({ workspaceId: "arch", limit: 1 });
    expect(again.cached).toBe(true);
    expect(again.centralSymbols).toHaveLength(1);
    expect(again.clusters).toHaveLength(1);
  });

  it("clips very long symbol names", async () => {
    const longName = `compute${"X".repeat(300)}`;
    write(
      "src/billing/long.ts",
      `import { roundCents } from "./money";\n\nexport function ${longName}() {\n  return roundCents(1) + roundCents(2);\n}\n`,
    );
    await indexWorkspace({ workspaceId: "arch", mode: "incremental" });
    await ensureGraphReady("arch");
    const report = await architectureReport({ workspaceId: "arch", limit: 30 });
    const long = report.centralSymbols.find((symbol) => symbol.label.startsWith("computeXXX"));
    expect(long).toBeDefined();
    expect(long!.label.length).toBeLessThanOrEqual(160);
    expect(long!.label.endsWith("…")).toBe(true);
  });

  it("serves the report over MCP within maxTokens", async () => {
    const server = createMcpServer({ defaultPath: workspaceRoot, version: "test" });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain("architecture_report");
      const result = await client.callTool({ name: "architecture_report", arguments: {} });
      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{ type: string; text: string }>;
      const body = JSON.parse(content[0]!.text) as {
        results: Array<{ workspaceId: string; report: { clusters: unknown[] } }>;
        metrics: { truncated: boolean };
      };
      expect(body.results[0]!.workspaceId).toBe("arch");
      expect(body.results[0]!.report.clusters.length).toBeGreaterThan(0);
      expect(body.metrics.truncated).toBe(false);

      const small = await client.callTool({
        name: "architecture_report",
        arguments: { maxTokens: 200 },
      });
      const smallBody = JSON.parse((small.content as Array<{ text: string }>)[0]!.text) as {
        metrics: { truncated: boolean; responseTokens: number };
      };
      expect(smallBody.metrics.truncated).toBe(true);
      expect(smallBody.metrics.responseTokens).toBeLessThanOrEqual(200);
    } finally {
      await client.close();
      await server.close();
    }
  });

  describe("openez report", () => {
    const run = (cwd: string, ...args: string[]) => {
      closeAllWorkspaceDbs();
      closeRegistryDb();
      return spawnSync(process.execPath, [CLI, "report", ...args], {
        cwd,
        encoding: "utf8",
        env: process.env,
      });
    };

    it("prints the text report, and JSON with --json", () => {
      const text = run(workspaceRoot);
      expect(text.status).toBe(0);
      expect(text.stdout).toContain("Clusters (largest first):");
      expect(text.stdout).toContain("src/billing");
      expect(text.stderr).toBe("");

      const json = run(workspaceRoot, "--json", "--limit", "2");
      expect(json.status).toBe(0);
      const parsed = JSON.parse(json.stdout);
      expect(parsed.workspaceId).toBe("arch");
      expect(parsed.centralSymbols.length).toBeLessThanOrEqual(2);
    });

    it("exits with code 2 when the workspace has no code", async () => {
      const docsRoot = path.join(tempRoot, "docs-only");
      fs.mkdirSync(docsRoot);
      fs.writeFileSync(path.join(docsRoot, "README.md"), "# Notes\n\nOnly prose here.\n");
      await createRegistryRepository().createWorkspace({
        id: "docs-only",
        name: "docs-only",
        rootPath: docsRoot,
      });
      await indexWorkspace({ workspaceId: "docs-only", mode: "full" });
      const result = run(docsRoot, "--json");
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout).error).toMatchObject({
        code: "not_found",
        workspaceId: "docs-only",
      });
    });

    it("fails with exit code 1 and a JSON error outside a workspace or for a bad limit", () => {
      const elsewhere = path.join(tempRoot, "elsewhere");
      fs.mkdirSync(elsewhere);
      const outside = run(elsewhere, "--json");
      expect(outside.status).toBe(1);
      expect(JSON.parse(outside.stdout).error.code).toBe("no_workspace");

      const badLimit = run(workspaceRoot, "--limit", "0");
      expect(badLimit.status).toBe(1);
      expect(badLimit.stderr).toContain("--limit");
    });
  });
});
