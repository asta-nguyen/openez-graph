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
import { indexWorkspaceWithGraph } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";

let registryRoot: string;
let workspaceRoot: string;
let workspaceId: string;

beforeEach(() => {
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-filename-registry-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-filename-workspace-"));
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

async function ranked(query: string) {
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  workspaceId = workspace.id;
  await indexWorkspace({ workspaceId });
  const result = await codeQuery({
    workspaceId,
    query,
    recordMetrics: false,
    skipGraphExpand: true,
  });
  return result.sources.map((source) => source.path);
}

// Files whose text repeats the question's words, so plain FTS prefers them to the answer.
function writeNoise(words = "react query client configured") {
  for (const n of [1, 2, 3, 4]) {
    write(
      `components/Widget${n}.tsx`,
      `export function Widget${n}() { return "${`${words} `.repeat(6)}"; }\n`,
    );
  }
}

describe("file name stage", () => {
  it("ranks a file named after the question's words first", async () => {
    writeNoise();
    write("lib/query/queryClient.ts", "export function makeClient() { return new Map(); }\n");

    expect((await ranked("where is the React Query client configured?"))[0]).toBe(
      "lib/query/queryClient.ts",
    );
  });

  it("matches word stems and prefixes across the file name", async () => {
    writeNoise("where authentication state provided react client app");
    write("providers/AuthProvider.tsx", "export function Shell() { return null; }\n");

    expect((await ranked("where is authentication state provided to the react client"))[0]).toBe(
      "providers/AuthProvider.tsx",
    );
  });

  it("counts a common file name only when its directory matches too", async () => {
    for (const dir of ["home", "about", "pricing", "settings", "account", "blog", "checkout"]) {
      write(`app/${dir}/page.tsx`, `export default function Page() { return "${dir} page"; }\n`);
    }

    const results = await ranked("where is the checkout page");
    expect(results[0]).toBe("app/checkout/page.tsx");
  });

  it("leaves ranking alone when no file name matches", async () => {
    writeNoise();
    write("lib/query/queryClient.ts", "export function makeClient() { return new Map(); }\n");

    const results = await ranked("where are widgets rendered");
    expect(results).not.toContain("lib/query/queryClient.ts");
  });

  it("sees files added while waiting for graph readiness", async () => {
    writeNoise();
    const query = "where is the react query client configured";
    await ranked(query);
    write("lib/query/queryClient.ts", "export function makeClient() { return new Map(); }\n");

    const result = await codeQuery({
      workspaceId,
      query,
      recordMetrics: false,
      ensureGraph: async (id) => {
        await indexWorkspaceWithGraph({ workspaceId: id });
      },
    });
    expect(result.sources[0]?.path).toBe("lib/query/queryClient.ts");
  });

  it("does not reuse the empty file list seen during a full reindex", async () => {
    writeNoise();
    write("lib/query/queryClient.ts", "export function makeClient() { return new Map(); }\n");
    const { id } = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const search = () =>
      codeQuery({
        workspaceId: id,
        query: "where is the react query client configured",
        recordMetrics: false,
        skipGraphExpand: true,
      });
    await indexWorkspace({
      workspaceId: id,
      mode: "full",
      onProgress: async ({ progress }) => {
        if (progress === 5) expect((await search()).sources).toHaveLength(0);
      },
    });

    expect((await search()).sources[0]?.path).toBe("lib/query/queryClient.ts");
  });

  it("sees a rename indexed by another process", async () => {
    // Noise for both names, so only the file name stage can put either file first.
    writeNoise("react query client configured cache store");
    write("lib/query/queryClient.ts", "export function makeClient() { return new Map(); }\n");
    expect((await ranked("where is the react query client configured"))[0]).toBe(
      "lib/query/queryClient.ts",
    );

    fs.renameSync(
      path.join(workspaceRoot, "lib/query/queryClient.ts"),
      path.join(workspaceRoot, "lib/query/cacheStore.ts"),
    );
    const indexer = path.resolve(import.meta.dir, "../packages/indexer/src/index-workspace.ts");
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const { indexWorkspace } = await import(${JSON.stringify(indexer)}); await indexWorkspace({ workspaceId: ${JSON.stringify(workspaceId)}, mode: "incremental" });`,
      ],
      { env: process.env },
    );
    expect(child.exitCode).toBe(0);

    const query = (text: string) =>
      codeQuery({ workspaceId, query: text, recordMetrics: false, skipGraphExpand: true }).then(
        (result) => result.sources.map((source) => source.path),
      );
    expect(await query("where is the react query client configured")).not.toContain(
      "lib/query/queryClient.ts",
    );
    expect((await query("where is the cache store"))[0]).toBe("lib/query/cacheStore.ts");
  });
});

describe("project and build files", () => {
  // Ordering.API.csproj, build.gradle and pom.xml are named after the module they build and are
  // short, so both the file name stage and BM25 would put them above the module's code.
  function writeOrderingModule() {
    write(
      "src/Ordering.API/Ordering.API.csproj",
      [
        '<Project Sdk="Microsoft.NET.Sdk.Web">',
        "  <PropertyGroup><RootNamespace>Ordering.API</RootNamespace></PropertyGroup>",
        "  <ItemGroup>",
        '    <PackageReference Include="MediatR" />',
        '    <ProjectReference Include="..\\Ordering.Domain\\Ordering.Domain.csproj" />',
        "  </ItemGroup>",
        "</Project>",
        "",
      ].join("\n"),
    );
    write(
      "src/Ordering.Domain/pom.xml",
      "<project><artifactId>ordering-domain</artifactId></project>\n",
    );
    write("src/orders/build.gradle", "plugins { id 'java' }\ndescription = 'orders'\n");
    write(
      "src/Ordering.API/Application/Commands/CreateOrderCommandHandler.cs",
      [
        "namespace Ordering.API.Application.Commands;",
        "",
        "public class CreateOrderCommandHandler",
        "{",
        "    private readonly IOrderRepository _orderRepository;",
        "",
        "    public async Task<bool> Handle(CreateOrderCommand message)",
        "    {",
        "        var order = new Order(message.UserId, message.City, message.Street);",
        "        foreach (var item in message.OrderItems)",
        "        {",
        "            order.AddOrderItem(item.ProductId, item.UnitPrice, item.Units);",
        "        }",
        "        _orderRepository.Add(order);",
        "        return await _orderRepository.UnitOfWork.SaveEntitiesAsync();",
        "    }",
        "}",
        "",
      ].join("\n"),
    );
    write(
      "src/Ordering.API/Apis/OrdersApi.cs",
      [
        "public static class OrdersApi",
        "{",
        "    public static async Task<Results<Ok, BadRequest<string>>> CreateOrderAsync(",
        "        CreateOrderRequest request, OrderServices services)",
        "    {",
        "        var command = new CreateOrderCommand(request.Items, request.UserId, request.City);",
        '        return await services.Mediator.Send(command) ? TypedResults.Ok() : TypedResults.BadRequest("failed");',
        "    }",
        "}",
        "",
      ].join("\n"),
    );
  }

  it("ranks the code above project files named after its module", async () => {
    writeOrderingModule();

    const paths = await ranked("how is an order created");
    const codeFiles = [
      "src/Ordering.API/Application/Commands/CreateOrderCommandHandler.cs",
      "src/Ordering.API/Apis/OrdersApi.cs",
    ];
    for (const file of codeFiles) expect(paths).toContain(file);
    const lastCode = Math.max(...codeFiles.map((file) => paths.indexOf(file)));
    const projectFiles = paths.filter((file) => /\.(csproj|xml|gradle)$/.test(file));
    expect(projectFiles).toContain("src/Ordering.API/Ordering.API.csproj");
    for (const file of projectFiles) expect(paths.indexOf(file)).toBeGreaterThan(lastCode);
  });

  it("still ranks a project file first for a question about the build", async () => {
    writeOrderingModule();

    for (const question of [
      "which packages does Ordering.API reference",
      "Which Packages does Ordering.API reference",
    ]) {
      expect((await ranked(question))[0]).toBe("src/Ordering.API/Ordering.API.csproj");
    }
  });
});
