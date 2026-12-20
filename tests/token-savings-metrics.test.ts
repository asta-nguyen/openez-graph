import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { codeQuery } from "../packages/core/src/retrieval";
import { countTokens } from "../packages/core/src/tokenizer";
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
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-savings-registry-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-savings-workspace-"));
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

// A class is indexed as one chunk for the class and one for each method, so
// the method bodies sit in two chunks.
const LEDGER = [
  "export class Ledger {",
  "  private entries: number[] = [];",
  "",
  "  addEntry(amount: number) {",
  "    const rounded = Math.round(amount * 100) / 100;",
  "    this.entries.push(rounded);",
  "    return rounded;",
  "  }",
  "",
  "  balance() {",
  "    let total = 0;",
  "    for (const entry of this.entries) total += entry;",
  "    return Math.round(total * 100) / 100;",
  "  }",
  "}",
  "",
].join("\n");

async function indexLedger() {
  fs.writeFileSync(path.join(workspaceRoot, "ledger.ts"), LEDGER);
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  await indexWorkspace({ workspaceId: workspace.id });
  return workspace;
}

async function loggedQueries() {
  const rows = await createWorkspaceRepository(workspaceRoot).queryRaw(
    "SELECT count(*) AS c FROM query_logs",
  );
  return Number((rows[0] as { c: number }).c);
}

describe("code_query token-savings metrics", () => {
  it("counts each selected file once, as it is on disk", async () => {
    const workspace = await indexLedger();
    const chunkRows = await createWorkspaceRepository(workspaceRoot).queryRaw(
      "SELECT coalesce(sum(token_count), 0) AS tokens FROM chunks",
    );
    const fileTokens = countTokens(LEDGER);
    // The overlapping chunks add up to more than the file: the old baseline.
    expect(Number((chunkRows[0] as { tokens: number }).tokens)).toBeGreaterThan(fileTokens);

    const result = await codeQuery({
      workspaceId: workspace.id,
      query: "ledger balance",
      ensureGraph: ensureGraphReady,
    });
    expect(result.sources.map((source) => source.path)).toContain("ledger.ts");
    expect(result.metrics.selectedFullFileTokens).toBe(fileTokens);
    expect(result.metrics.estimatedTokensSaved).toBe(
      Math.max(0, fileTokens - result.metrics.retrievalTokens),
    );
  });

  it("counts a selected file that was deleted after indexing as nothing", async () => {
    const workspace = await indexLedger();
    fs.rmSync(path.join(workspaceRoot, "ledger.ts"));
    const result = await codeQuery({
      workspaceId: workspace.id,
      query: "ledger balance",
      ensureGraph: ensureGraphReady,
    });
    expect(result.metrics.selectedFullFileTokens).toBe(0);
    expect(result.metrics.estimatedTokensSaved).toBe(0);
  });

  it("logs a query only when asked, so searches by a person stay out of the totals", async () => {
    const workspace = await indexLedger();
    await codeQuery({ workspaceId: workspace.id, query: "ledger balance", skipGraphExpand: true });
    expect(await loggedQueries()).toBe(0);

    await codeQuery({
      workspaceId: workspace.id,
      query: "ledger balance",
      skipGraphExpand: true,
      recordMetrics: true,
    });
    expect(await loggedQueries()).toBe(1);
  });
});
