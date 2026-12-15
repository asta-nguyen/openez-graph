import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { codeQuery } from "../packages/core/src/retrieval";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";

let registryRoot: string;
let workspaceRoot: string;

beforeEach(() => {
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-stale-registry-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-stale-workspace-"));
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

function write(file: string, content: string) {
  fs.writeFileSync(path.join(workspaceRoot, file), content);
}

async function indexed() {
  write("money.ts", "export function roundCents(n: number) {\n  return Math.round(n);\n}\n");
  write("cart.ts", 'import { roundCents } from "./money";\nexport const total = roundCents(3);\n');
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  await indexWorkspace({ workspaceId: workspace.id });
  return (query: string) =>
    codeQuery({
      workspaceId: workspace.id,
      query,
      recordMetrics: false,
      ensureGraph: ensureGraphReady,
    });
}

describe("files changed after indexing", () => {
  it("says nothing when the results match the files on disk", async () => {
    const query = await indexed();
    const result = await query("roundCents");
    expect(result.staleFiles).toBeUndefined();
    expect(result.answerContext).not.toContain("Warning:");
  });

  it("ignores a file that was touched but not changed", async () => {
    const query = await indexed();
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(workspaceRoot, "money.ts"), later, later);
    expect((await query("roundCents")).staleFiles).toBeUndefined();
  });

  it("warns first about edited and deleted result files, callers included", async () => {
    const query = await indexed();
    write("money.ts", "\n\nexport function roundCents(n: number) {\n  return Math.round(n);\n}\n");
    fs.rmSync(path.join(workspaceRoot, "cart.ts"));
    const result = await query("roundCents");
    expect(result.staleFiles).toEqual([
      { path: "money.ts", state: "changed" },
      { path: "cart.ts", state: "deleted" },
    ]);
    expect(result.answerContext.split("\n")[0]).toBe(
      "Warning: 2 files have changed since indexing, so code and line numbers from them may be out of date; read them directly: money.ts, cart.ts (deleted).",
    );
  });
});
