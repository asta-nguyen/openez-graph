import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createMcpServer } from "../apps/mcp/src/mcp-core";
import { codeContext } from "../packages/core/src/graph";
import { codeQuery } from "../packages/core/src/retrieval";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  writeLocalWorkspaceConfig,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";
import { scanWorkspaceFiles } from "../packages/indexer/src/scanner";

let registryRoot: string;
let workspaceRoot: string;
let workspaceId: string;

beforeEach(() => {
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-member-registry-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-member-workspace-"));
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
  await ensureGraphReady(workspaceId);
}

const query = async (text: string) =>
  (
    await codeQuery({
      workspaceId,
      query: text,
      recordMetrics: false,
      ensureGraph: ensureGraphReady,
    })
  ).answerContext ?? "";

function writeServices() {
  write(
    "src/OrderService.cs",
    [
      "namespace Shop;", // 1
      "", // 2
      "public class OrderService", // 3
      "{", // 4
      "    public void Create(int amount)", // 5
      "    {", // 6
      "        Validate(amount);", // 7
      "    }", // 8
      "", // 9
      "    public void Validate(int amount)", // 10
      "    {", // 11
      '        if (amount <= 0) throw new System.Exception("bad");', // 12
      "    }", // 13
      "}", // 14
      "",
    ].join("\n"),
  );
  write(
    "src/InvoiceService.cs",
    [
      "namespace Shop;", // 1
      "", // 2
      "public class InvoiceService", // 3
      "{", // 4
      "    public void Validate(decimal total)", // 5
      "    {", // 6
      "    }", // 7
      "}", // 8
      "",
    ].join("\n"),
  );
}

describe("member lookups by bare name", () => {
  it("finds a C# method by its bare name, Class.Method and path:line", async () => {
    write(
      "src/OrderService.cs",
      [
        "namespace Shop;",
        "public class OrderService",
        "{",
        "    public void Create(int amount) { Validate(amount); }",
        "    public void Validate(int amount) { }",
        "}",
        "",
      ].join("\n"),
    );
    await index();

    for (const reference of [
      "Validate",
      "OrderService.Validate",
      "OrderService::Validate",
      "src/OrderService.cs:5",
    ]) {
      const context = await codeContext({
        workspaceId,
        symbolOrPath: reference,
        hops: 1,
        limit: 10,
      });
      expect(context.symbol?.label).toBe("OrderService::Validate");
      expect(context.symbol?.startLine).toBe(5);
      expect(context.callers.map((caller) => caller.label)).toEqual(["OrderService::Create"]);
    }

    const card = await query("what calls Validate");
    expect(card).toContain("[symbol: OrderService::Validate | src/OrderService.cs:5]");
    expect(card).toContain("src/OrderService.cs:4 OrderService::Create");
  });

  it("reads path:line for .c++ files and treats path#123 as a name, not a line", async () => {
    write(
      "src/engine.c++",
      [
        "class Engine {", // 1
        "public:", // 2
        "  void start();", // 3
        "};", // 4
        "void Engine::start() {", // 5
        "}", // 6
        "",
      ].join("\n"),
    );
    await index();

    const byLine = await codeContext({
      workspaceId,
      symbolOrPath: "src/engine.c++:5",
      hops: 1,
      limit: 10,
    });
    expect(byLine.symbol?.label).toBe("Engine::start");
    expect(byLine.symbol?.startLine).toBe(5);

    const byHash = await codeContext({
      workspaceId,
      symbolOrPath: "src/engine.c++#5",
      hops: 1,
      limit: 10,
    });
    expect(byHash.symbol).toBeUndefined();
  });

  it("reads a Windows path:line in code_query", async () => {
    write(
      "src/OrderService.cs",
      [
        "namespace Shop;",
        "public class OrderService",
        "{",
        "    public void Create(int amount) { Validate(amount); }",
        "    public void Validate(int amount) { }",
        "}",
        "",
      ].join("\n"),
    );
    await index();
    expect(await query("src\\OrderService.cs:5")).toContain(
      "[symbol: OrderService::Validate | src/OrderService.cs:5]",
    );
  });

  it("gives no symbol card for a bare name that more than 10 members share", async () => {
    for (let n = 0; n < 11; n++) {
      write(
        `src/Handler${n}.cs`,
        `namespace Shop;\npublic class Handler${n}\n{\n    public void Handle(int id) { }\n}\n`,
      );
    }
    await index();
    expect(await query("Handle")).not.toContain("[symbol:");

    // Ten members still get a card.
    fs.rmSync(path.join(workspaceRoot, "src/Handler10.cs"));
    await indexWorkspace({ workspaceId });
    await ensureGraphReady(workspaceId);
    expect(await query("Handle")).toContain("[symbol: Handler");
  });

  it("finds a Ruby method whose name ends in ? or ! by its bare name", async () => {
    write(
      "app/user.rb",
      [
        "class User",
        "  def admin?",
        "    true",
        "  end",
        "",
        "  def save!",
        "    admin?",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    await index();
    const admin = await codeContext({ workspaceId, symbolOrPath: "admin?", hops: 1, limit: 10 });
    expect(admin.symbol?.label).toBe("User::admin?");
    const save = await codeContext({ workspaceId, symbolOrPath: "save!", hops: 1, limit: 10 });
    expect(save.symbol?.label).toBe("User::save!");
  });

  it("finds both spellings of a qualified name when one spelling matches exactly", async () => {
    write(
      "src/cart.ts",
      ["export class Cart {", "  total(): number { return 0; }", "}", ""].join("\n"),
    );
    write(
      "src/Cart.cs",
      [
        "namespace Shop;",
        "public class Cart",
        "{",
        "    public int total() { return 0; }",
        "}",
        "",
      ].join("\n"),
    );
    await index();

    for (const reference of ["Cart.total", "Cart::total"]) {
      const context = await codeContext({
        workspaceId,
        symbolOrPath: reference,
        hops: 1,
        limit: 10,
      });
      const labels = [
        context.symbol?.label,
        ...(context.otherDefinitions ?? []).map((other) => other.label),
      ];
      expect(labels.sort()).toEqual(["Cart.total", "Cart::total"]);
      expect(context.definitionCount).toBe(2);
    }
  });

  it("lists every same-named symbol with its lines and says which one is shown", async () => {
    writeServices();
    await index();

    const context = await codeContext({
      workspaceId,
      symbolOrPath: "Validate",
      hops: 1,
      limit: 10,
    });
    expect(context.definitionCount).toBe(2);
    expect(context.symbol?.label).toBe("OrderService::Validate"); // the one with a caller
    expect(context.otherDefinitions).toEqual([
      {
        label: "InvoiceService::Validate",
        path: "src/InvoiceService.cs",
        startLine: 5,
        endLine: 7,
      },
    ]);

    const card = await query("Validate");
    expect(card).toContain('Ambiguous: 2 symbols match "Validate"');
    expect(card).toContain("- src/InvoiceService.cs:5-7 InvoiceService::Validate");

    // Naming the file and line picks the other one, with no ambiguity note.
    const pinned = await query("src/InvoiceService.cs:5");
    expect(pinned).toContain("[symbol: InvoiceService::Validate | src/InvoiceService.cs:5-7]");
    expect(pinned).not.toContain("Ambiguous");
  });

  it("keeps each C# overload on its own lines and flags the overloads", async () => {
    write(
      "Validator.cs",
      [
        "public class Validator", // 1
        "{", // 2
        "    public bool Check(int order)", // 3
        "    {", // 4
        "        return order > 0;", // 5
        "    }", // 6
        "", // 7
        "    public bool Check(string invoice)", // 8
        "    {", // 9
        "        return invoice.Length > 0;", // 10
        "    }", // 11
        "", // 12
        "    public bool Both() { return Check(1); }", // 13
        "    public bool Neither() { return Check(1, 2); }", // 14
        "}", // 15
        "",
      ].join("\n"),
    );
    await index();

    const context = await codeContext({
      workspaceId,
      symbolOrPath: "Validator.Check",
      hops: 1,
      limit: 10,
    });
    expect(context.definitionCount).toBe(2);
    const lines = [
      context.symbol?.startLine,
      ...(context.otherDefinitions ?? []).map((d) => d.startLine),
    ];
    expect(lines.sort()).toEqual([3, 8]);

    const card = await query("Check");
    expect(card).toContain("(overload)");
    expect(card).toContain("Calls are linked to every overload whose parameter count fits");
    // Check(1) fits both one-parameter overloads; Check(1, 2) fits neither.
    expect(card).toContain("Validator::Both (fits 2 overloads)");
    expect(card).not.toContain("Validator::Neither");
    const result = await codeQuery({
      workspaceId,
      query: "Check",
      recordMetrics: false,
      ensureGraph: ensureGraphReady,
    });
    expect(result.symbol?.callers).toContainEqual(
      expect.objectContaining({ label: "Validator::Both", overloads: 2 }),
    );
  });

  it("numbers C# snippets in search results", async () => {
    writeServices();
    await index();
    const answer = await query("bad amount exception");
    expect(answer).toMatch(/\n12\t\s+if \(amount <= 0\)/);
  });

  it("looks up every table of a schema with more than 30", async () => {
    write(
      "db/schema.sql",
      Array.from({ length: 31 }, (_, n) => `CREATE TABLE table_${n + 1} (id int);`).join("\n") +
        "\n",
    );
    await index();
    const last = await codeContext({ workspaceId, symbolOrPath: "table_31", hops: 1, limit: 10 });
    expect(last.symbol?.label).toBe("table_31");
    expect(last.symbol?.startLine).toBe(31);
  });

  it("indexes .sql files with their CREATE statements as symbols", async () => {
    write(
      "db/schema.sql",
      [
        "CREATE TABLE orders (", // 1
        "  id int PRIMARY KEY", // 2
        ");", // 3
        "", // 4
        "CREATE FUNCTION get_customer_total(p text) RETURNS numeric AS $$", // 5
        "  SELECT sum(amount) FROM orders WHERE customer_id = p;", // 6
        "$$ LANGUAGE sql;", // 7
        "",
      ].join("\n"),
    );
    write("src/app.ts", "export const app = 1;\n");
    const files = await scanWorkspaceFiles({ rootPath: workspaceRoot });
    expect(files.map((file) => file.relativePath).sort()).toEqual(["db/schema.sql", "src/app.ts"]);
    await index();

    const card = await query("get_customer_total");
    expect(card).toContain("[symbol: get_customer_total | db/schema.sql:5-7]");
    const table = await query("orders");
    expect(table).toContain("db/schema.sql:1-3");
  });

  it("keeps finding members and SQL symbols across a full reindex and an edit in one MCP session", async () => {
    writeServices();
    write(
      "db/procs.sql",
      "CREATE PROCEDURE archive_orders AS\nBEGIN\n  DELETE FROM orders;\nEND\nGO\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await writeLocalWorkspaceConfig(workspace);
    const server = createMcpServer({ defaultPath: workspaceRoot, version: "test" });
    const client = new Client({ name: "member-lookup-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const text = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as Array<{ type: string; text?: string }>;
      const raw = content.map((item) => item.text ?? "").join("\n");
      return name === "code_query"
        ? (JSON.parse(raw) as { answerContext: string }).answerContext
        : raw;
    };
    try {
      await text("index_workspace", { path: workspaceRoot });
      await text("index_workspace", { path: workspaceRoot, mode: "full" });
      expect(await text("code_query", { query: "Validate" })).toContain(
        'Ambiguous: 2 symbols match "Validate"',
      );
      expect(await text("code_query", { query: "archive_orders" })).toContain(
        "[symbol: archive_orders | db/procs.sql:1-4]",
      );

      write(
        "db/procs.sql",
        "CREATE PROCEDURE purge_orders AS\nBEGIN\n  DELETE FROM orders;\nEND\nGO\n",
      );
      await text("index_workspace", { path: workspaceRoot });
      expect(await text("code_query", { query: "purge_orders" })).toContain(
        "[symbol: purge_orders | db/procs.sql:1-4]",
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
});
