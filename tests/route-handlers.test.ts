import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createMcpServer } from "../apps/mcp/src/mcp-core";
import {
  findRoutes,
  formatRouteLine,
  matchRoutePath,
  parseRouteQuery,
} from "../packages/core/src/routes";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";
import {
  classifyNextFile,
  djangoRegexRoute,
  extractDjangoUrlFacts,
  extractPythonRouteFacts,
} from "../packages/indexer/src/routes";

let registryRoot: string;
let workspaceRoot: string;

beforeEach(() => {
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-routes-registry-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-routes-workspace-"));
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

async function indexed() {
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  await indexWorkspace({ workspaceId: workspace.id });
  await ensureGraphReady(workspace.id);
  return workspace.id;
}

/** `METHOD path -> handler@file` for each match, in order. */
function summary(result: Awaited<ReturnType<typeof findRoutes>>): string[] {
  return result.routes.map(
    (route) =>
      `${route.method} ${route.path} -> ${route.handler ? `${route.handler.label}@${route.handler.path}` : `(${route.handlerText})`}`,
  );
}

function writeExpressApp() {
  write("express-api/package.json", JSON.stringify({ dependencies: { express: "^5.0.0" } }));
  write(
    "express-api/src/app.ts",
    [
      'import express from "express";',
      'import ordersRouter from "./routes/orders";',
      'import { usersRouter } from "./routes/users";',
      'import { auth } from "./middleware";',
      "const app = express();",
      "app.use(express.json());",
      'app.use("/api/orders", ordersRouter);',
      'app.use("/api", auth, usersRouter);',
      'app.get("/health", (req, res) => res.send("ok"));',
      "export default app;",
      "",
    ].join("\n"),
  );
  write("express-api/src/middleware.ts", "export function auth(req, res, next) { next(); }\n");
  write(
    "express-api/src/routes/orders.ts",
    [
      'import { Router } from "express";',
      'import { listOrders, createOrder } from "../handlers/orders";',
      'import * as ctrl from "../controllers/orders";',
      "const router = Router();",
      'router.get("/", listOrders);',
      'router.post("/", validate, createOrder);',
      'router.get("/:id", ctrl.getOrder);',
      'router.route("/:id/items").get(ctrl.listItems).delete((req, res) => res.end());',
      "function validate(req, res, next) { next(); }",
      "export default router;",
      "",
    ].join("\n"),
  );
  write(
    "express-api/src/routes/users.ts",
    [
      'import express from "express";',
      'import { UsersController } from "../controllers/users";',
      "const users = new UsersController();",
      "export const usersRouter = express.Router();",
      'usersRouter.get("/users/:userId", users.show.bind(users));',
      "",
    ].join("\n"),
  );
  write(
    "express-api/src/handlers/orders.ts",
    "export function listOrders(req, res) { res.json([]); }\nexport async function createOrder(req, res) { res.status(201).end(); }\n",
  );
  write(
    "express-api/src/controllers/orders.ts",
    "export function getOrder(req, res) {}\nexport function listItems(req, res) {}\n",
  );
  write(
    "express-api/src/controllers/users.ts",
    "export class UsersController {\n  show(req, res) {}\n}\n",
  );
  // A browser client calling the API is not a route.
  write(
    "express-api/src/client.ts",
    'import axios from "axios";\nexport function load() { return axios.get("/api/orders", { timeout: 5 }); }\n',
  );
  // A cache client made by another package is not a router, even next to express.
  write(
    "express-api/src/cache.ts",
    'import express from "express";\nimport { createClient } from "redis";\nconst redis = createClient();\nredis.get("/cache-key", () => {});\nexport const app = express();\n',
  );
  // CommonJS, mounted with an inline require.
  write(
    "express-api/legacy/server.js",
    "const express = require('express');\nconst app = express();\napp.use('/v1', require('./routes'));\nmodule.exports = app;\n",
  );
  write(
    "express-api/legacy/routes.js",
    "const router = require('express').Router();\nconst { getThing } = require('./things');\nrouter.get('/things/:id', getThing);\nmodule.exports = router;\n",
  );
  write(
    "express-api/legacy/things.js",
    "function getThing(req, res) {}\nmodule.exports = { getThing };\n",
  );
}

function writeNextApp() {
  write("web/package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
  write(
    "web/app/api/products/route.ts",
    "export async function GET() { return Response.json([]); }\nexport async function POST(request: Request) { return Response.json({}); }\nexport const dynamic = 'force-dynamic';\n",
  );
  write(
    "web/app/api/status/route.ts",
    "function withLogging(handler) { return handler; }\nexport const GET = withLogging(async () => Response.json({ ok: true }));\n",
  );
  write(
    "web/app/(shop)/products/[id]/page.tsx",
    "export default function ProductPage() { return null; }\n",
  );
  write("web/app/_internal/page.tsx", "export default function Hidden() { return null; }\n");
  write(
    "web/pages/api/legacy/[slug].ts",
    "export default function handler(req, res) { res.json({}); }\n",
  );
  write("web/pages/index.tsx", "export default function Home() { return null; }\n");
  write("web/pages/_app.tsx", "export default function App() { return null; }\n");
}

function writeNestApp() {
  write("nest/package.json", JSON.stringify({ dependencies: { "@nestjs/common": "^11.0.0" } }));
  write(
    "nest/src/main.ts",
    [
      'import { NestFactory } from "@nestjs/core";',
      'import { AppModule } from "./app.module";',
      "async function bootstrap() {",
      "  const app = await NestFactory.create(AppModule);",
      '  app.setGlobalPrefix("api");',
      "  await app.listen(3000);",
      "}",
      "bootstrap();",
      "",
    ].join("\n"),
  );
  write("nest/src/app.module.ts", "export class AppModule {}\n");
  write(
    "nest/src/invoices/invoices.controller.ts",
    [
      'import { Body, Controller, Get, Param, Post } from "@nestjs/common";',
      "",
      '@Controller("invoices")',
      "export class InvoicesController {",
      '  @Get(":id")',
      '  findOne(@Param("id") id: string) {',
      "    return id;",
      "  }",
      "",
      "  @Post()",
      "  create(@Body() body: unknown) {",
      "    return body;",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
}

function writeFastApiApp() {
  write("api/__init__.py", "");
  write("api/routers/__init__.py", "");
  write(
    "api/main.py",
    [
      "from fastapi import FastAPI",
      "from .routers import orders",
      "from .routers.users import router as users_router",
      "",
      "app = FastAPI()",
      'app.include_router(orders.router, prefix="/v2")',
      "app.include_router(users_router)",
      "",
      "",
      '@app.get("/health")',
      "def health():",
      '    return {"ok": True}',
      "",
    ].join("\n"),
  );
  write(
    "api/routers/orders.py",
    [
      "from fastapi import APIRouter",
      "",
      'router = APIRouter(prefix="/orders", tags=["orders"])',
      "",
      "",
      '@router.get("/{order_id}")',
      "async def read_order(order_id: int):",
      '    return {"id": order_id}',
      "",
      "",
      '@router.post("")',
      "def create_order():",
      "    return {}",
      "",
    ].join("\n"),
  );
  write(
    "api/routers/users.py",
    [
      "from fastapi import APIRouter",
      "",
      'router = APIRouter(prefix="/users")',
      "",
      "",
      '@router.api_route("/{user_id}", methods=["GET", "DELETE"])',
      "def user(user_id: int):",
      "    return {}",
      "",
    ].join("\n"),
  );
}

describe("route path matching", () => {
  it("matches request paths against framework patterns", () => {
    expect(matchRoutePath("/orders/:id", "/orders/42")).not.toBeNull();
    expect(matchRoutePath("/orders/{order_id}", "/orders/42")).not.toBeNull();
    expect(matchRoutePath("/orders/[id]", "/orders/42")).not.toBeNull();
    expect(matchRoutePath("/docs/[...slug]", "/docs/a/b")).not.toBeNull();
    expect(matchRoutePath("/docs/[[...slug]]", "/docs")).not.toBeNull();
    expect(matchRoutePath("/docs/[...slug]", "/docs")).toBeNull();
    expect(matchRoutePath("/files/*splat", "/files/a/b.txt")).not.toBeNull();
    expect(matchRoutePath("/files/{*splat}", "/files")).not.toBeNull();
    expect(matchRoutePath("/static/{file_path:path}", "/static/css/site.css")).not.toBeNull();
    expect(matchRoutePath("/users/:id(\\d+)", "/users/12")).not.toBeNull();
    expect(matchRoutePath("/orders/:id", "/orders")).toBeNull();
    expect(matchRoutePath("/orders/:id", "/users/42")).toBeNull();
    // A prefix the code computes stands for any number of segments, none included
    // (`BASE_PATH = ""`).
    expect(matchRoutePath("/${settings.API_V1_STR}/items/{id}", "/api/v1/items/7")).not.toBeNull();
    expect(matchRoutePath("/${settings.API_V1_STR}/items/{id}", "/items/7")).not.toBeNull();
    expect(matchRoutePath("/${settings.API_V1_STR}/items/{id}", "/users/7")).toBeNull();
    // A placeholder that swallows the whole path ranks below the route it prefixes.
    expect(
      matchRoutePath("/${settings.BASE_PATH}/api/users/<pk>", "/api/users/7")!,
    ).toBeGreaterThan(matchRoutePath("/${settings.BASE_PATH}", "/api/users/7")!);
    // A literal segment outranks a parameter.
    expect(matchRoutePath("/orders/new", "/orders/new")!).toBeGreaterThan(
      matchRoutePath("/orders/:id", "/orders/new")!,
    );
  });

  it("reads method and path from a query", () => {
    expect(parseRouteQuery("post /orders/42?x=1")).toEqual({ method: "POST", path: "/orders/42" });
    expect(parseRouteQuery("/orders")).toEqual({ path: "/orders" });
    expect(parseRouteQuery("DELETE")).toEqual({ method: "DELETE" });
    expect(parseRouteQuery("orders")).toEqual({ text: "orders" });
  });

  it("classifies Next.js files", () => {
    expect(classifyNextFile("", "src/app/(shop)/orders/[id]/route.ts")).toEqual({
      kind: "app-route",
      path: "/orders/[id]",
    });
    expect(classifyNextFile("web", "web/pages/api/orders/index.ts")).toEqual({
      kind: "pages-api",
      path: "/api/orders",
    });
    expect(classifyNextFile("", "app/@modal/(.)photo/page.tsx")).toBeNull();
    expect(classifyNextFile("", "pages/_document.tsx")).toBeNull();
    expect(classifyNextFile("", "app/orders/layout.tsx")).toBeNull();
  });

  it("turns f-string parts into placeholders and keeps class-based FastAPI handlers", () => {
    const facts = extractPythonRouteFacts(
      [
        "from fastapi import APIRouter",
        "router = APIRouter()",
        'base = "/x"',
        '@router.get(f"{base}/dynamic")',
        "def dynamic(): ...",
        "class Views:",
        '    @router.put("/views/{id}")',
        "    async def update(self, id: int): ...",
      ].join("\n"),
    );
    expect(facts.routes.map((route) => `${route.method} ${route.path} ${route.className}`)).toEqual(
      ["GET ${base}/dynamic undefined", "PUT /views/{id} Views"],
    );
  });
});

describe("route nodes linked to handlers", () => {
  it("answers which handler serves a request in Express, Next.js, NestJS and FastAPI", async () => {
    writeExpressApp();
    writeNextApp();
    writeNestApp();
    writeFastApiApp();
    const workspaceId = await indexed();

    const all = await findRoutes({ workspaceId, limit: 500 });
    expect(summary(all).sort()).toEqual(
      [
        // Express: mounted routers across files, ESM and CommonJS.
        "GET /api/orders -> listOrders@express-api/src/handlers/orders.ts",
        "POST /api/orders -> createOrder@express-api/src/handlers/orders.ts",
        "GET /api/orders/:id -> getOrder@express-api/src/controllers/orders.ts",
        "GET /api/orders/:id/items -> listItems@express-api/src/controllers/orders.ts",
        "DELETE /api/orders/:id/items -> ((req, res) => res.end())",
        "GET /api/users/:userId -> UsersController.show@express-api/src/controllers/users.ts",
        'GET /health -> ((req, res) => res.send("ok"))',
        "GET /v1/things/:id -> getThing@express-api/legacy/things.js",
        // Next.js App Router and Pages Router.
        "GET /api/products -> GET@web/app/api/products/route.ts",
        "POST /api/products -> POST@web/app/api/products/route.ts",
        "GET /api/status -> GET@web/app/api/status/route.ts",
        "GET /products/[id] -> ProductPage@web/app/(shop)/products/[id]/page.tsx",
        "ANY /api/legacy/[slug] -> handler@web/pages/api/legacy/[slug].ts",
        "GET / -> Home@web/pages/index.tsx",
        // NestJS with the global prefix.
        "GET /api/invoices/:id -> InvoicesController.findOne@nest/src/invoices/invoices.controller.ts",
        "POST /api/invoices -> InvoicesController.create@nest/src/invoices/invoices.controller.ts",
        // FastAPI routers included with prefixes.
        "GET /v2/orders/{order_id} -> read_order@api/routers/orders.py",
        "POST /v2/orders -> create_order@api/routers/orders.py",
        "GET /users/{user_id} -> user@api/routers/users.py",
        "DELETE /users/{user_id} -> user@api/routers/users.py",
        "GET /health -> health@api/main.py",
      ].sort(),
    );

    const post = await findRoutes({ workspaceId, query: "POST /api/orders" });
    expect(summary(post)).toEqual([
      "POST /api/orders -> createOrder@express-api/src/handlers/orders.ts",
    ]);
    expect(post.routes[0]?.middleware).toEqual(["validate"]);
    expect(post.routes[0]?.handler?.startLine).toBe(2);
    expect(post.ambiguous).toBe(false);

    // A concrete request path matches parameter patterns; the literal route wins ties.
    expect(summary(await findRoutes({ workspaceId, query: "GET /v2/orders/17" }))).toEqual([
      "GET /v2/orders/{order_id} -> read_order@api/routers/orders.py",
    ]);
    expect(summary(await findRoutes({ workspaceId, query: "get /api/invoices/abc" }))).toEqual([
      "GET /api/invoices/:id -> InvoicesController.findOne@nest/src/invoices/invoices.controller.ts",
    ]);
    // Pages Router API handlers serve every method.
    expect(summary(await findRoutes({ workspaceId, query: "PATCH /api/legacy/x" }))).toEqual([
      "ANY /api/legacy/[slug] -> handler@web/pages/api/legacy/[slug].ts",
    ]);

    // Two apps both serve GET /health: both are listed and the answer is marked ambiguous.
    const health = await findRoutes({ workspaceId, query: "GET /health" });
    expect(health.routes.map((route) => route.framework).sort()).toEqual(["express", "fastapi"]);
    expect(health.ambiguous).toBe(true);

    // Free text matches paths and handler names.
    expect(summary(await findRoutes({ workspaceId, query: "read_order" }))).toEqual([
      "GET /v2/orders/{order_id} -> read_order@api/routers/orders.py",
    ]);
    expect((await findRoutes({ workspaceId, query: "POST /nowhere" })).total).toBe(0);

    // The graph holds route nodes, handled_by edges to handlers and declares_route edges.
    const workspace = await createRegistryRepository().getWorkspace(workspaceId);
    const repo = createWorkspaceRepository(workspace!.rootPath);
    const neighbors = await repo.graphNeighbors("POST /api/invoices", 1, 20, {
      edgeTypes: ["handled_by", "declares_route"],
    });
    const labels = neighbors.nodes.map((node) => String(node.label)).sort();
    expect(labels).toContain("InvoicesController.create");
    expect(labels).toContain("nest/src/invoices/invoices.controller.ts");
  });

  it("follows route changes on the next index", async () => {
    writeExpressApp();
    const workspaceId = await indexed();
    expect((await findRoutes({ workspaceId, query: "GET /api/orders/:id" })).total).toBe(1);

    write(
      "express-api/src/app.ts",
      fs
        .readFileSync(path.join(workspaceRoot, "express-api/src/app.ts"), "utf8")
        .replace('"/api/orders"', '"/api/v2/orders"'),
    );
    await indexWorkspace({ workspaceId, mode: "incremental" });
    await ensureGraphReady(workspaceId);
    expect((await findRoutes({ workspaceId, query: "GET /api/orders/:id" })).total).toBe(0);
    expect(summary(await findRoutes({ workspaceId, query: "GET /api/v2/orders/9" }))).toEqual([
      "GET /api/v2/orders/:id -> getOrder@express-api/src/controllers/orders.ts",
    ]);
  });

  it("follows chained routers and keeps prefixes computed in code as placeholders", async () => {
    // The RealWorld Express layout: Router().use(...) chains and an anonymous default export.
    write(
      "server/main.ts",
      'import express from "express";\nimport routes from "./routes";\nconst app = express();\napp.use(routes);\n',
    );
    write(
      "server/routes.ts",
      [
        'import { Router } from "express";',
        'import tags from "./tags";',
        'import auth from "./auth";',
        "const api = Router().use(tags).use(auth);",
        'export default Router().use("/api", api);',
        "",
      ].join("\n"),
    );
    write(
      "server/tags.ts",
      'import { Router } from "express";\nconst router = Router();\nrouter.get("/tags", listTags);\nfunction listTags(req, res) {}\nexport default router;\n',
    );
    write(
      "server/auth.ts",
      'import { Router } from "express";\nconst API = process.env.API ?? "";\nconst router = Router();\nrouter.post(`/login`, login);\nfunction login(req, res) {}\nexport default Router().use(`${API}/v1`, router);\n',
    );
    write("py/__init__.py", "");
    write(
      "py/main.py",
      "from fastapi import FastAPI\nfrom .config import settings\nfrom .items import router\napp = FastAPI()\napp.include_router(router, prefix=settings.API_V1_STR)\n",
    );
    write("py/config.py", "class Settings:\n    API_V1_STR = '/api/v1'\nsettings = Settings()\n");
    write(
      "py/items.py",
      'from fastapi import APIRouter\nrouter = APIRouter(prefix="/items")\n\n@router.get("/{item_id}")\ndef read_item(item_id: int):\n    return {}\n',
    );
    const workspaceId = await indexed();
    expect(summary(await findRoutes({ workspaceId })).sort()).toEqual([
      "GET /${settings.API_V1_STR}/items/{item_id} -> read_item@py/items.py",
      "GET /api/tags -> listTags@server/tags.ts",
      "POST /api/${API}/v1/login -> login@server/auth.ts",
    ]);
    expect(summary(await findRoutes({ workspaceId, query: "GET /api/v1/items/3" }))).toEqual([
      "GET /${settings.API_V1_STR}/items/{item_id} -> read_item@py/items.py",
    ]);
    expect((await findRoutes({ workspaceId })).routes.some((route) => route.unmounted)).toBe(false);
  });

  it("marks routes on a router that nothing mounts", async () => {
    write(
      "src/routes.ts",
      'import { Router } from "express";\nconst router = Router();\nrouter.get("/orphans", (req, res) => res.end());\nexport default router;\n',
    );
    const workspaceId = await indexed();
    const result = await findRoutes({ workspaceId, query: "/orphans" });
    expect(result.routes).toHaveLength(1);
    expect(result.routes[0]?.unmounted).toBe(true);
  });
});

describe("route lookup for agents", () => {
  it("answers through the code_routes MCP tool", async () => {
    writeNestApp();
    await indexed();
    const server = createMcpServer({ defaultPath: workspaceRoot, version: "test", build: "test" });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("code_routes");

      const result = await client.callTool({
        name: "code_routes",
        arguments: { query: "POST /api/invoices" },
      });
      const text = (result.content as Array<{ type: string; text: string }>)[0]!.text;
      const body = JSON.parse(text) as {
        results: Array<{ total: number; routes: Array<Record<string, any>> }>;
      };
      expect(body.results[0]?.total).toBe(1);
      expect(body.results[0]?.routes[0]).toMatchObject({
        method: "POST",
        path: "/api/invoices",
        framework: "nestjs",
        file: "nest/src/invoices/invoices.controller.ts",
        handler: {
          label: "InvoicesController.create",
          path: "nest/src/invoices/invoices.controller.ts",
          // The symbol's range starts at its decorator.
          startLine: 10,
        },
      });

      const missing = JSON.parse(
        (
          (await client.callTool({ name: "code_routes", arguments: { query: "GET /nowhere" } }))
            .content as Array<{ text: string }>
        )[0]!.text,
      ) as { results: Array<{ total: number; hint?: string }> };
      expect(missing.results[0]?.total).toBe(0);
      expect(missing.results[0]?.hint).toContain("Flask, Django and Django REST framework");
    } finally {
      await client.close();
    }
  });

  it("keeps code_routes current through a full reindex and an edit in one MCP session", async () => {
    writeFastApiApp();
    await indexed();
    const server = createMcpServer({ defaultPath: workspaceRoot, version: "test", build: "test" });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const lookup = async (query: string) => {
      const result = await client.callTool({ name: "code_routes", arguments: { query } });
      const body = JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as {
        results: Array<{ routes: Array<{ path: string; handler: { label: string } | null }> }>;
      };
      return body.results[0]!.routes.map((route) => `${route.path} ${route.handler?.label}`);
    };
    try {
      expect(await lookup("GET /v2/orders/1")).toEqual(["/v2/orders/{order_id} read_order"]);
      await client.callTool({ name: "index_workspace", arguments: { mode: "full" } });
      expect(await lookup("GET /v2/orders/1")).toEqual(["/v2/orders/{order_id} read_order"]);
      write(
        "api/routers/orders.py",
        fs
          .readFileSync(path.join(workspaceRoot, "api/routers/orders.py"), "utf8")
          .replace("async def read_order(", "async def fetch_order("),
      );
      await client.callTool({ name: "index_workspace", arguments: { mode: "incremental" } });
      expect(await lookup("GET /v2/orders/1")).toEqual(["/v2/orders/{order_id} fetch_order"]);
    } finally {
      await client.close();
    }
  });

  it("answers through openez routes with text, JSON and exit codes", async () => {
    writeExpressApp();
    writeFastApiApp();
    await indexed();
    closeAllWorkspaceDbs();
    closeRegistryDb();
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [path.resolve(import.meta.dir, "../apps/cli/src/cli.ts"), ...args],
        {
          cwd: workspaceRoot,
          encoding: "utf8",
          env: process.env,
        },
      );

    const text = run("routes", "POST", "/api/orders");
    expect(text.status).toBe(0);
    expect(text.stdout.trim()).toBe(
      "POST /api/orders -> createOrder (express-api/src/handlers/orders.ts:2) [express; middleware: validate]",
    );
    expect(text.stderr).toBe("");

    const json = run("routes", "/v2/orders/5", "--json");
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(
      parsed.routes.map((route: { handler: { label: string } }) => route.handler.label),
    ).toEqual(["read_order"]);

    const ambiguous = run("routes", "GET /health");
    expect(ambiguous.status).toBe(3);
    expect(ambiguous.stdout).toContain("Several handlers serve the same route");

    const missing = run("routes", "GET /nowhere", "--json");
    expect(missing.status).toBe(2);
    expect(JSON.parse(missing.stdout).error.code).toBe("not_found");

    const filtered = run("routes", "--method", "delete");
    expect(filtered.status).toBe(0);
    expect(filtered.stdout).toContain("DELETE /api/orders/:id/items");
    expect(filtered.stdout).toContain("DELETE /users/{user_id} -> user (api/routers/users.py:");
    expect(filtered.stdout).not.toContain("GET ");
  });
});

function writeFlaskApp() {
  write("shop/__init__.py", "");
  write(
    "shop/app.py",
    [
      "from flask import Flask",
      "from .orders import orders_bp",
      "from .admin import admin",
      "from .views import ReportView",
      "",
      "app = Flask(__name__)",
      "app.register_blueprint(orders_bp)",
      'app.register_blueprint(admin, url_prefix="/backoffice")',
      'app.add_url_rule("/reports/<int:report_id>", view_func=ReportView.as_view("report"))',
      "",
      "",
      '@app.route("/status")',
      "def status():",
      '    return "ok"',
      "",
      "",
      '@app.get("/items/<int:item_id>")',
      "def get_item(item_id):",
      "    return {}",
      "",
    ].join("\n"),
  );
  write(
    "shop/orders.py",
    [
      "from flask import Blueprint",
      "",
      'orders_bp = Blueprint("orders", __name__, url_prefix="/orders")',
      "",
      "",
      '@orders_bp.route("/", methods=["GET", "POST"])',
      "def orders():",
      "    return []",
      "",
      "",
      '@orders_bp.route("/<int:order_id>", methods=["DELETE"])',
      "def delete_order(order_id):",
      '    return ""',
      "",
    ].join("\n"),
  );
  write(
    "shop/admin.py",
    'from flask import Blueprint\n\nadmin = Blueprint("admin", __name__, url_prefix="/admin")\n\n\n@admin.get("/stats")\ndef stats():\n    return {}\n',
  );
  write(
    "shop/views.py",
    [
      "from flask.views import MethodView",
      "",
      "",
      "class ReportView(MethodView):",
      "    def get(self, report_id):",
      "        return {}",
      "",
      "    def delete(self, report_id):",
      '        return ""',
      "",
    ].join("\n"),
  );
}

function writeDjangoApp() {
  write("mysite/__init__.py", "");
  write(
    "mysite/urls.py",
    [
      "from django.urls import include, path",
      "from . import views",
      "",
      "urlpatterns = [",
      '    path("api/", include("polls.urls")),',
      '    path("ping/", views.ping, name="ping"),',
      "]",
      "",
    ].join("\n"),
  );
  write("mysite/views.py", 'def ping(request):\n    return "pong"\n');
  write("polls/__init__.py", "");
  write(
    "polls/urls.py",
    [
      "from django.urls import path, re_path",
      "from . import views",
      "from .views import QuestionView",
      "",
      "urlpatterns = [",
      '    path("questions/", views.index, name="index"),',
      '    path("questions/<int:pk>/", QuestionView.as_view(), name="detail"),',
      '    re_path(r"^archive/(?P<year>[0-9]{4})/$", views.archive),',
      "]",
      "",
    ].join("\n"),
  );
  write(
    "polls/views.py",
    [
      "from django.views import View",
      "",
      "",
      "def index(request):",
      "    return []",
      "",
      "",
      "def archive(request, year):",
      "    return []",
      "",
      "",
      "class QuestionView(View):",
      "    def get(self, request, pk):",
      "        return {}",
      "",
      "    def post(self, request, pk):",
      "        return {}",
      "",
    ].join("\n"),
  );
}

function writeHonoApp() {
  write("hono-app/package.json", JSON.stringify({ dependencies: { hono: "^4.0.0" } }));
  write(
    "hono-app/src/index.ts",
    [
      'import { Hono } from "hono";',
      'import books from "./books";',
      'import { authors } from "./authors";',
      "",
      'const app = new Hono().basePath("/api");',
      'app.route("/books", books);',
      'app.route("/authors", authors);',
      'app.get("/", (c) => c.text("ok"));',
      'app.on(["PUT", "DELETE"], "/cache", purge);',
      "function purge(c) {",
      "  return c.text('purged');",
      "}",
      "export default app;",
      "",
    ].join("\n"),
  );
  write(
    "hono-app/src/books.ts",
    [
      'import { Hono } from "hono";',
      'import { listBooks, getBook } from "./handlers";',
      "const books = new Hono();",
      'books.get("/", listBooks).get("/:id{[0-9]+}", getBook).post("/", (c) => c.json({}));',
      "export default books;",
      "",
    ].join("\n"),
  );
  write(
    "hono-app/src/authors.ts",
    [
      'import { Hono } from "hono";',
      "export const authors = new Hono();",
      'const v2 = authors.basePath("/v2");',
      'v2.get("/:name", showAuthor);',
      "function showAuthor(c) {",
      "  return c.text('author');",
      "}",
      "",
    ].join("\n"),
  );
  write(
    "hono-app/src/handlers.ts",
    "export function listBooks(c) { return c.json([]); }\nexport function getBook(c) { return c.json({}); }\n",
  );
}

describe("Flask, Django and Hono routes", () => {
  it("links each route to its handler", async () => {
    writeFlaskApp();
    writeDjangoApp();
    writeHonoApp();
    const workspaceId = await indexed();
    const all = await findRoutes({ workspaceId, limit: 500 });
    expect(summary(all).sort()).toEqual(
      [
        // Flask: blueprints with their own url_prefix, one replaced at registration,
        // shortcut decorators and a MethodView registered with add_url_rule.
        "GET /orders -> orders@shop/orders.py",
        "POST /orders -> orders@shop/orders.py",
        "DELETE /orders/<int:order_id> -> delete_order@shop/orders.py",
        "GET /backoffice/stats -> stats@shop/admin.py",
        "GET /status -> status@shop/app.py",
        "GET /items/<int:item_id> -> get_item@shop/app.py",
        "GET /reports/<int:report_id> -> ReportView::get@shop/views.py",
        "DELETE /reports/<int:report_id> -> ReportView::delete@shop/views.py",
        // Django: include() prefixes, function views through `from . import views`,
        // a class-based view split per method, and a re_path regex.
        "ANY /api/questions -> index@polls/views.py",
        "GET /api/questions/<int:pk> -> QuestionView::get@polls/views.py",
        "POST /api/questions/<int:pk> -> QuestionView::post@polls/views.py",
        "ANY /api/archive/<year> -> archive@polls/views.py",
        "ANY /ping -> ping@mysite/views.py",
        // Hono: basePath, app.route sub-apps, chained routes, app.on and a sub-app's basePath.
        'GET /api -> ((c) => c.text("ok"))',
        "PUT /api/cache -> purge@hono-app/src/index.ts",
        "DELETE /api/cache -> purge@hono-app/src/index.ts",
        "GET /api/books -> listBooks@hono-app/src/handlers.ts",
        "GET /api/books/:id{[0-9]+} -> getBook@hono-app/src/handlers.ts",
        "POST /api/books -> ((c) => c.json({}))",
        "GET /api/authors/v2/:name -> showAuthor@hono-app/src/authors.ts",
      ].sort(),
    );
    expect(new Set(all.routes.map((route) => route.framework))).toEqual(
      new Set(["flask", "django", "hono"]),
    );
    expect(all.routes.some((route) => route.unmounted)).toBe(false);

    expect(summary(await findRoutes({ workspaceId, query: "DELETE /orders/31" }))).toEqual([
      "DELETE /orders/<int:order_id> -> delete_order@shop/orders.py",
    ]);
    expect(summary(await findRoutes({ workspaceId, query: "POST /api/questions/7/" }))).toEqual([
      "POST /api/questions/<int:pk> -> QuestionView::post@polls/views.py",
    ]);
    // A Django view serves every method unless its class says otherwise.
    expect(summary(await findRoutes({ workspaceId, query: "PATCH /api/archive/2024" }))).toEqual([
      "ANY /api/archive/<year> -> archive@polls/views.py",
    ]);
    expect(summary(await findRoutes({ workspaceId, query: "GET /api/books/12" }))).toEqual([
      "GET /api/books/:id{[0-9]+} -> getBook@hono-app/src/handlers.ts",
    ]);
  });

  it("expands Django REST framework routers into viewset actions", async () => {
    write("mysite/__init__.py", "");
    write(
      "mysite/urls.py",
      [
        "from django.urls import include, path",
        "",
        "urlpatterns = [",
        '    path("", include("api.urls")),',
        '    path("shop/", include("shop.urls")),',
        "]",
        "",
      ].join("\n"),
    );
    write("api/__init__.py", "");
    write(
      "api/urls.py",
      [
        "from django.urls import include, path",
        "from rest_framework.routers import DefaultRouter",
        "from external_pkg.views import ExternalViewSet",
        "from .views import ArticleViewSet, TagViewSet",
        "from . import views",
        "",
        "router = DefaultRouter()",
        'router.register(r"articles", ArticleViewSet, basename="article")',
        'router.register("tags", TagViewSet)',
        'router.register("legacy", views.LegacyViewSet)',
        'router.register("ext", ExternalViewSet)',
        "",
        "urlpatterns = [",
        '    path("api/", include(router.urls)),',
        "]",
        "",
      ].join("\n"),
    );
    write(
      "api/views.py",
      [
        "from rest_framework import mixins, viewsets",
        "from rest_framework.decorators import action",
        "from .base import BaseViewSet",
        "",
        "",
        "class ArticleViewSet(mixins.CreateModelMixin, mixins.ListModelMixin, viewsets.GenericViewSet):",
        '    lookup_field = "slug"',
        "",
        "    def list(self, request):",
        "        return []",
        "",
        "    def retrieve(self, request, slug=None):",
        "        return {}",
        "",
        '    @action(detail=True, methods=["post"], url_path="favorite")',
        "    def favorite(self, request, slug=None):",
        "        return {}",
        "",
        "    @favorite.mapping.delete",
        "    def unfavorite(self, request, slug=None):",
        "        return {}",
        "",
        "    @action(detail=False)",
        "    def feed(self, request):",
        "        return []",
        "",
        "",
        "class TagViewSet(viewsets.ReadOnlyModelViewSet):",
        "    queryset = None",
        "",
        "",
        "class LegacyViewSet(BaseViewSet):",
        "    pass",
        "",
      ].join("\n"),
    );
    write(
      "api/base.py",
      [
        "from rest_framework import viewsets",
        "",
        "",
        "class BaseViewSet(viewsets.ViewSet):",
        "    def destroy(self, request, pk=None):",
        "        return None",
        "",
      ].join("\n"),
    );
    write("shop/__init__.py", "");
    write(
      "shop/routers.py",
      [
        "from rest_framework import routers",
        "from .views import JobViewSet, LoopViewSet, OrderViewSet",
        "",
        "router = routers.SimpleRouter()",
        'router.register(r"orders", OrderViewSet)',
        // Bases that loop back on themselves give no actions, and no hang.
        'router.register("loops", LoopViewSet)',
        "",
        "internal = routers.DefaultRouter()",
        'internal.register("jobs", JobViewSet)',
        "",
      ].join("\n"),
    );
    write(
      "shop/urls.py",
      [
        "from django.urls import path",
        "from .routers import router",
        "",
        "urlpatterns = []",
        "urlpatterns += router.urls",
        "",
      ].join("\n"),
    );
    write(
      "shop/views.py",
      [
        "from rest_framework import viewsets",
        "",
        "",
        "class OrderViewSet(viewsets.ModelViewSet):",
        "    queryset = None",
        "",
        "",
        "class JobViewSet(viewsets.ViewSet):",
        "    def list(self, request):",
        "        return []",
        "",
        "",
        "class LoopViewSet(LoopBase):",
        "    pass",
        "",
        "",
        "class LoopBase(LoopViewSet):",
        "    pass",
        "",
      ].join("\n"),
    );
    const workspaceId = await indexed();
    const all = await findRoutes({ workspaceId, limit: 500 });
    expect(summary(all).sort()).toEqual(
      [
        // Own methods, DRF mixins (linked to the viewset class), the lookup_field,
        // @action routes and an extra method mapped onto one.
        "GET /api/articles -> ArticleViewSet::list@api/views.py",
        "POST /api/articles -> ArticleViewSet@api/views.py",
        "GET /api/articles/<slug> -> ArticleViewSet::retrieve@api/views.py",
        "POST /api/articles/<slug>/favorite -> ArticleViewSet::favorite@api/views.py",
        "DELETE /api/articles/<slug>/favorite -> ArticleViewSet::unfavorite@api/views.py",
        "GET /api/articles/feed -> ArticleViewSet::feed@api/views.py",
        "GET /api/tags -> TagViewSet@api/views.py",
        "GET /api/tags/<pk> -> TagViewSet@api/views.py",
        // A method from a base class in another module.
        "DELETE /api/legacy/<pk> -> BaseViewSet::destroy@api/base.py",
        // A viewset outside the workspace: every method, unresolved.
        "ANY /api/ext -> (ExternalViewSet)",
        "ANY /api/ext/<pk> -> (ExternalViewSet)",
        // A router imported into a URLconf and added with `urlpatterns += router.urls`.
        "GET /shop/orders -> OrderViewSet@shop/views.py",
        "POST /shop/orders -> OrderViewSet@shop/views.py",
        "GET /shop/orders/<pk> -> OrderViewSet@shop/views.py",
        "PUT /shop/orders/<pk> -> OrderViewSet@shop/views.py",
        "PATCH /shop/orders/<pk> -> OrderViewSet@shop/views.py",
        "DELETE /shop/orders/<pk> -> OrderViewSet@shop/views.py",
        // A router no URLconf mounts.
        "GET /jobs -> JobViewSet::list@shop/views.py",
      ].sort(),
    );
    expect(new Set(all.routes.map((route) => route.framework))).toEqual(new Set(["drf"]));
    expect(all.routes.filter((route) => route.unmounted).map((route) => route.path)).toEqual([
      "/jobs",
    ]);

    const create = await findRoutes({ workspaceId, query: "POST /api/articles/" });
    expect(create.routes[0]?.note).toBe("create() inherited from CreateModelMixin");
    expect(formatRouteLine(create.routes[0]!)).toContain(
      "drf; create() inherited from CreateModelMixin",
    );
    expect(
      summary(
        await findRoutes({ workspaceId, query: "DELETE /api/articles/hello-world/favorite/" }),
      ),
    ).toEqual(["DELETE /api/articles/<slug>/favorite -> ArticleViewSet::unfavorite@api/views.py"]);
    // A literal list action wins over the detail route, as in DRF.
    expect(summary(await findRoutes({ workspaceId, query: "GET /api/articles/feed" }))[0]).toBe(
      "GET /api/articles/feed -> ArticleViewSet::feed@api/views.py",
    );
  });

  it("follows named Django pattern lists and URLconfs that import no Django module", async () => {
    write("proj/__init__.py", "");
    write(
      "proj/urls.py",
      [
        "from django.conf import settings",
        "from django.urls import include, path",
        "from rest_framework.urlpatterns import format_suffix_patterns",
        "from . import views",
        "",
        "_patterns = [",
        '    path("api/", include("core.api.urls")),',
        '    path("", views.home),',
        "]",
        "",
        "urlpatterns = format_suffix_patterns([",
        "    path(settings.BASE_PATH, include(_patterns)),",
        "])",
        "",
      ].join("\n"),
    );
    write("proj/views.py", "def home(request):\n    return None\n");
    write("core/__init__.py", "");
    write("core/api/__init__.py", "");
    write(
      "core/api/urls.py",
      [
        "from core.api.routers import CoreRouter",
        "from . import views",
        "",
        "router = CoreRouter()",
        'router.register("widgets", views.WidgetViewSet)',
        "urlpatterns = router.urls",
        "",
      ].join("\n"),
    );
    write(
      "core/api/routers.py",
      "from rest_framework.routers import DefaultRouter\n\n\nclass CoreRouter(DefaultRouter):\n    pass\n",
    );
    write(
      "core/api/views.py",
      "from rest_framework.viewsets import ModelViewSet\n\n\nclass WidgetViewSet(ModelViewSet):\n    pass\n",
    );
    const workspaceId = await indexed();
    expect(summary(await findRoutes({ workspaceId, limit: 500 })).sort()).toEqual(
      [
        "ANY /${settings.BASE_PATH} -> home@proj/views.py",
        "GET /${settings.BASE_PATH}/api/widgets -> WidgetViewSet@core/api/views.py",
        "POST /${settings.BASE_PATH}/api/widgets -> WidgetViewSet@core/api/views.py",
        "GET /${settings.BASE_PATH}/api/widgets/<pk> -> WidgetViewSet@core/api/views.py",
        "PUT /${settings.BASE_PATH}/api/widgets/<pk> -> WidgetViewSet@core/api/views.py",
        "PATCH /${settings.BASE_PATH}/api/widgets/<pk> -> WidgetViewSet@core/api/views.py",
        "DELETE /${settings.BASE_PATH}/api/widgets/<pk> -> WidgetViewSet@core/api/views.py",
      ].sort(),
    );
    // The computed base path may be empty, so a request without it still finds the route.
    const [best] = (await findRoutes({ workspaceId, query: "PATCH /api/widgets/3/" })).routes;
    expect(best?.path).toBe("/${settings.BASE_PATH}/api/widgets/<pk>");
    expect(best?.note).toBe("partial_update() inherited from ModelViewSet");
  });

  it("follows blueprints that a Flask app factory imports inside create_app()", async () => {
    write(
      "factory/__init__.py",
      "from flask import Flask\n\n\ndef create_app():\n    app = Flask(__name__)\n    from . import auth\n    app.register_blueprint(auth.bp)\n    return app\n",
    );
    write(
      "factory/auth.py",
      'from flask import Blueprint\n\nbp = Blueprint("auth", __name__, url_prefix="/auth")\n\n\n@bp.route("/login", methods=("GET", "POST"))\ndef login():\n    return ""\n',
    );
    const workspaceId = await indexed();
    const result = await findRoutes({ workspaceId, query: "POST /auth/login" });
    expect(summary(result)).toEqual(["POST /auth/login -> login@factory/auth.py"]);
    expect(result.routes[0]?.unmounted).toBeUndefined();
  });

  it("turns re_path regexes into routes", () => {
    const facts = extractDjangoUrlFacts(
      "from django.conf.urls import url\nfrom .views import ProfileView\nurlpatterns = [\n    url(r'^profiles/(?P<username>\\w+)/?$',\n        ProfileView.as_view()),\n    url(r'^admin/', admin.site.urls),\n]\n",
    );
    expect(facts.patterns.map((pattern) => `${pattern.route} ${pattern.handlerText}`)).toEqual([
      "profiles/<username>/ ProfileView.as_view()",
    ]);
    expect(djangoRegexRoute("^archive/(?P<year>[0-9]{4})/(?P<slug>[-\\w]+)/$")).toBe(
      "archive/<year>/<slug>/",
    );
    expect(djangoRegexRoute("^page/([0-9]+)/$")).toBe("page/<param>/");
    expect(matchRoutePath("/files/<path:name>", "/files/a/b.txt")).not.toBeNull();
    expect(matchRoutePath("/items/<int:item_id>", "/items/4")).not.toBeNull();
  });
});
