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
// the method bodies sit in two chunks. The class has enough methods that the
// file is larger than the response, so the saving is positive.
const LEDGER = [
  "export class Ledger {",
  "  private entries: number[] = [];",
  "",
  "  balance() {",
  "    let total = 0;",
  "    for (const entry of this.entries) total += entry;",
  "    return Math.round(total * 100) / 100;",
  "  }",
  ...Array.from({ length: 40 }, (_, index) => [
    "",
    `  addEntry${index}(amount: number, note: string) {`,
    `    const rounded = Math.round(amount * ${index + 2}) / ${index + 2};`,
    "    if (note.length > 0) this.entries.push(rounded);",
    `    return { rounded, note, slot: ${index} };`,
    "  }",
  ]).flat(),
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

async function savedCounts() {
  return (await createWorkspaceRepository(workspaceRoot).queryRaw(
    "SELECT tokens FROM document_token_counts",
  )) as Array<{ tokens: number }>;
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
      measureSavings: true,
      ensureGraph: ensureGraphReady,
    });
    expect(result.sources.map((source) => source.path)).toContain("ledger.ts");
    expect(result.metrics.selectedFullFileTokens).toBe(fileTokens);
    expect(result.metrics.estimatedTokensSaved).toBe(fileTokens - result.metrics.retrievalTokens);
    expect(result.metrics.estimatedTokensSaved).toBeGreaterThan(0);
  });

  it("counts a selected file that was deleted after indexing as nothing", async () => {
    const workspace = await indexLedger();
    fs.rmSync(path.join(workspaceRoot, "ledger.ts"));
    const result = await codeQuery({
      workspaceId: workspace.id,
      query: "ledger balance",
      measureSavings: true,
      ensureGraph: ensureGraphReady,
    });
    expect(result.metrics.selectedFullFileTokens).toBe(0);
    expect(result.metrics.estimatedTokensSaved).toBe(0);
  });

  it("skips counting the selected files unless the caller measures savings", async () => {
    const workspace = await indexLedger();
    const result = await codeQuery({
      workspaceId: workspace.id,
      query: "ledger balance",
      ensureGraph: ensureGraphReady,
    });
    expect(result.sources.map((source) => source.path)).toContain("ledger.ts");
    expect(result.metrics.selectedFullFileTokens).toBe(0);
    expect(result.metrics.estimatedTokensSaved).toBe(0);
    expect(result.metrics.method).toBe("not-measured");
    expect(await savedCounts()).toEqual([]);
  });

  it("saves each file's count for its content and counts an edited file again", async () => {
    const workspace = await indexLedger();
    const measure = () =>
      codeQuery({
        workspaceId: workspace.id,
        query: "ledger balance",
        measureSavings: true,
        ensureGraph: ensureGraphReady,
      });
    const first = await measure();
    expect(first.metrics.selectedFullFileTokens).toBe(countTokens(LEDGER));
    expect((await savedCounts()).map((row) => row.tokens)).toEqual([countTokens(LEDGER)]);

    // A saved count is used as is while the file is unchanged.
    const repo = createWorkspaceRepository(workspaceRoot);
    await repo.executeRaw("UPDATE document_token_counts SET tokens = 7");
    expect((await measure()).metrics.selectedFullFileTokens).toBe(7);

    // Edited on disk but not indexed yet: counted from disk, nothing saved for the old content.
    const edited = `${LEDGER}\n// a comment added after indexing\n`;
    fs.writeFileSync(path.join(workspaceRoot, "ledger.ts"), edited);
    expect((await measure()).metrics.selectedFullFileTokens).toBe(countTokens(edited));
    expect((await savedCounts()).map((row) => row.tokens)).toEqual([7]);

    // After indexing, the saved row's content no longer matches, so the file is counted again.
    await indexWorkspace({ workspaceId: workspace.id });
    expect((await measure()).metrics.selectedFullFileTokens).toBe(countTokens(edited));
    expect((await savedCounts()).map((row) => row.tokens)).toEqual([countTokens(edited)]);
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
