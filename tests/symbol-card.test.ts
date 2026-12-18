import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { codeQuery, symbolReferenceFromQuery } from "../packages/core/src/retrieval";
import { numberChunk } from "../packages/core/src/source-lines";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";

let registryRoot: string;
let workspaceRoot: string;
let workspaceId: string;

beforeEach(() => {
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-card-registry-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-card-workspace-"));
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
  fs.mkdirSync(path.dirname(path.join(workspaceRoot, file)), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, file), content);
}

async function index() {
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  workspaceId = workspace.id;
  await indexWorkspace({ workspaceId });
}

const run = (query: string, maxTokens?: number) =>
  codeQuery({ workspaceId, query, maxTokens, recordMetrics: false, ensureGraph: ensureGraphReady });

function writeLedger() {
  write(
    "ledger.ts",
    'import { roundCents } from "./money";\n\n' +
      "export function settleLedger(total: number) {\n" +
      "  const rounded = roundCents(total);\n" +
      "  return rounded;\n" +
      "}\n",
  );
  write("money.ts", "export function roundCents(n: number) {\n  return Math.round(n);\n}\n");
  write(
    "checkout.ts",
    'import { settleLedger } from "./ledger";\n\n' +
      "export function checkout() {\n" +
      "  const before = 1;\n" +
      "  return settleLedger(before);\n" +
      "}\n",
  );
}

describe("symbolReferenceFromQuery", () => {
  it("reads symbol names, path#symbol and relation questions", () => {
    expect(symbolReferenceFromQuery("settleLedger")).toBe("settleLedger");
    expect(symbolReferenceFromQuery("`Scene.render()`")).toBe("Scene.render");
    expect(symbolReferenceFromQuery("src/a.ts#mutate")).toBe("src/a.ts#mutate");
    expect(symbolReferenceFromQuery("what calls settleLedger?")).toBe("settleLedger");
    expect(symbolReferenceFromQuery("callers of crate::db::open")).toBe("crate::db::open");
    expect(symbolReferenceFromQuery("where is roundCents defined")).toBe("roundCents");
    expect(symbolReferenceFromQuery("src/a.ts:42")).toBe("src/a.ts:42");
    expect(symbolReferenceFromQuery("src\\a.ts:42")).toBe("src\\a.ts:42");
    expect(symbolReferenceFromQuery("what calls src/a.ts:42")).toBe("src/a.ts:42");
    expect(symbolReferenceFromQuery("how is auth checked")).toBeUndefined();
    expect(symbolReferenceFromQuery("auth middleware")).toBeUndefined();
  });
});

describe("symbol card in code_query", () => {
  it("returns definition, callers with call-site lines, callees and numbered source", async () => {
    writeLedger();
    await index();

    const result = await run("settleLedger");
    const card = result.answerContext.split("\n\n")[0]!;
    expect(card).toStartWith("[symbol: settleLedger | ledger.ts:3-6]");
    expect(card).toContain("Callers (1):\n- checkout.ts:5 checkout");
    expect(card).toContain("Calls (1):\n- money.ts:1 roundCents");
    expect(card).toContain("Source:\n3\texport function settleLedger(total: number) {\n4\t");
    expect(result.sources[0]).toMatchObject({ path: "ledger.ts", startLine: 3, endLine: 6 });
    expect(result.symbol).toMatchObject({
      label: "settleLedger",
      path: "ledger.ts",
      totalCallers: 1,
      callers: [{ label: "checkout", path: "checkout.ts", line: 5 }],
    });
    // The definition is not repeated as a ranked snippet.
    expect(result.answerContext.match(/export function settleLedger/g)?.length).toBe(1);
  });

  it("numbers ranked snippets and leaves the callers first for relation questions", async () => {
    writeLedger();
    await index();

    const result = await run("what calls settleLedger");
    expect(result.sources[0]?.path).toBe("checkout.ts");
    expect(result.sources.at(-1)).toMatchObject({ path: "ledger.ts", reason: "symbol-definition" });
    expect(result.answerContext).toContain("5\t  return settleLedger(before);");
  });

  it("keeps the card within half the budget and points at the rest of a long body", async () => {
    const body = Array.from({ length: 400 }, (_, i) => `  const value${i} = ${i};`).join("\n");
    write("long.ts", `export function longOne() {\n${body}\n  return 1;\n}\n`);
    await index();

    const result = await run("longOne", 600);
    const card = result.answerContext.split("\n\n")[0]!;
    expect(card).toStartWith("[symbol: longOne | long.ts:1-");
    expect(card).toMatch(/… \d+ more lines: read long\.ts:\d+-403/);
  });

  it("shows no source or numbers once the file changed after indexing", async () => {
    writeLedger();
    await index();
    write("ledger.ts", "// rewritten\nexport const settleLedger = 0;\n");

    const result = await run("settleLedger");
    expect(result.answerContext).not.toContain("Source:");
    expect(result.answerContext).not.toMatch(/^\d+\texport function settleLedger/m);
  });

  it("adds no card for a name the graph does not know", async () => {
    writeLedger();
    await index();

    const result = await run("unknownThing");
    expect(result.answerContext).not.toContain("[symbol:");
    expect(result.symbol).toBeUndefined();
  });
});

describe("numberChunk", () => {
  it("numbers matching chunks, including ones split mid-line, and rejects changed files", () => {
    const file = ["a();", "function f() {", "  b();", "}", ""];
    expect(numberChunk("function f() {\n  b();\n}", 2, file)).toBe(
      "2\tfunction f() {\n3\t  b();\n4\t}",
    );
    expect(numberChunk("f() {\n  b();\n}", 2, file)).toBe("2\tf() {\n3\t  b();\n4\t}");
    expect(numberChunk("function f() {\n  c();\n}", 2, file)).toBeNull();
    expect(numberChunk("x", 9, file)).toBeNull();
    expect(numberChunk("x", 1, null)).toBeNull();
  });
});
