import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { autoIndexAndSync, createMcpServer } from "../apps/mcp/src/mcp-core";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  findRegisteredWorkspace,
  writeLocalWorkspaceConfig,
} from "../packages/db/src/sqlite/index";
import { indexWorkspace } from "../packages/indexer/src";

// A workspace registered at the home folder writes its hint to ~/.openez/workspace.json, next to
// the shared registry. An agent opened in an unregistered project under home used to walk up to
// that hint and index or search the whole home folder (225,933 files, 4.2 million chunks, a
// 25 GB MCP process). The home workspace is used only when the session runs at home itself.

let tempDir: string;
let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openez-home-scope-")));
  home = path.join(tempDir, "home");
  fs.mkdirSync(path.join(home, ".openez"), { recursive: true });
  savedHome = process.env.HOME;
  process.env.HOME = home;
  // The registry lives in ~/.openez, as it does by default.
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(home, ".openez", "registry.sqlite");
  closeRegistryDb();
  closeAllWorkspaceDbs();
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function write(relativePath: string, content: string): string {
  const file = path.join(home, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return path.dirname(file);
}

async function registerHomeWorkspace() {
  write("notes/home-only.md", "# homeonlymarker\n\nA note that lives in the home folder.\n");
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: home });
  await writeLocalWorkspaceConfig(workspace);
  expect(fs.existsSync(path.join(home, ".openez", "workspace.json"))).toBe(true);
  return workspace;
}

/** An unregistered project under home with no Git root and no workspace hint of its own. */
function unregisteredProject(): string {
  return write(
    "projects/penta-holding-website-html/index.html",
    "<html><body>pentamarker</body></html>\n",
  );
}

async function connect(defaultPath: string) {
  const server = createMcpServer({ defaultPath, version: "test", build: "test" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function toolText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .map((part) => part.text ?? "")
    .join("\n");
}

describe("home folder workspace scope", () => {
  it("MCP startup in an unregistered project under home does not index the home workspace", async () => {
    const homeWorkspace = await registerHomeWorkspace();
    const project = unregisteredProject();

    await autoIndexAndSync(project);

    const after = await createRegistryRepository().getWorkspace(homeWorkspace.id);
    expect(after?.lastIndexedAt).toBeFalsy();
    expect(fs.existsSync(path.join(home, ".openez", "index.sqlite"))).toBe(false);
  });

  it("read tools in an unregistered project under home do not default to the home workspace", async () => {
    const homeWorkspace = await registerHomeWorkspace();
    await indexWorkspace({ workspaceId: homeWorkspace.id, mode: "full" });
    const indexedAt = (await createRegistryRepository().getWorkspace(homeWorkspace.id))
      ?.lastIndexedAt;
    const project = unregisteredProject();
    const client = await connect(project);

    for (const [name, args] of [
      ["code_query", { query: "homeonlymarker" }],
      ["code_outline", { path: "notes/home-only.md" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      const text = toolText(result);
      expect(result.isError).toBe(true);
      expect(text).toContain("not indexed");
      expect(text).not.toContain("homeonlymarker");
    }
    // No catch-up indexing of the home workspace either.
    expect((await createRegistryRepository().getWorkspace(homeWorkspace.id))?.lastIndexedAt).toBe(
      indexedAt,
    );
    await client.close();
  });

  it("the lookup from a project under home ignores the home folder hint", async () => {
    await registerHomeWorkspace();
    expect(await findRegisteredWorkspace(unregisteredProject())).toBeNull();
  });

  it("a session at the home folder itself still finds the home workspace", async () => {
    const homeWorkspace = await registerHomeWorkspace();
    expect((await findRegisteredWorkspace(home))?.id).toBe(homeWorkspace.id);
  });

  it("a subdirectory of a registered project under home still finds that project", async () => {
    await registerHomeWorkspace();
    const app = write("projects/app/package.json", "{}\n");
    write("projects/app/src/main.ts", "export function appmarker() { return 1; }\n");
    const appWorkspace = await createRegistryRepository().ensureWorkspace({ rootPath: app });
    await writeLocalWorkspaceConfig(appWorkspace);
    const sub = path.join(app, "src");

    expect((await findRegisteredWorkspace(sub))?.id).toBe(appWorkspace.id);
    await autoIndexAndSync(sub);
    expect(
      (await createRegistryRepository().getWorkspace(appWorkspace.id))?.lastIndexedAt,
    ).toBeTruthy();

    const client = await connect(sub);
    const result = await client.callTool({ name: "code_query", arguments: { query: "appmarker" } });
    expect(result.isError).toBeFalsy();
    expect(toolText(result)).toContain("appmarker");
    await client.close();
  });

  it("a registered non-Git project under home still works with the home workspace registered", async () => {
    await registerHomeWorkspace();
    const plain = write("work/plain/readme.md", "# plainmarker\n");
    const plainWorkspace = await createRegistryRepository().ensureWorkspace({ rootPath: plain });
    await writeLocalWorkspaceConfig(plainWorkspace);

    await autoIndexAndSync(plain);
    expect(
      (await createRegistryRepository().getWorkspace(plainWorkspace.id))?.lastIndexedAt,
    ).toBeTruthy();
    expect(fs.existsSync(path.join(home, ".openez", "index.sqlite"))).toBe(false);
  });
});
