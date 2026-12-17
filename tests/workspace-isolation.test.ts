import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createMcpServer } from "../apps/mcp/src/mcp-core";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  getWorkspaceDb,
  readLocalWorkspaceConfig,
  writeLocalWorkspaceConfig,
} from "../packages/db/src/sqlite";
import { indexWorkspace } from "../packages/indexer/src";

// A cloned repository is untrusted input: its `.openez` folder must not select another
// registered project, redirect index writes through a symlink, or let tool calls reach other
// projects unless the user turned cross-workspace access on.

let tempDir: string;

beforeEach(() => {
  tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "openez-isolation-")));
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempDir, "registry.sqlite");
  delete process.env.OPENEZ_MCP_CROSS_WORKSPACE;
  closeRegistryDb();
  closeAllWorkspaceDbs();
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.OPENEZ_MCP_CROSS_WORKSPACE;
});

function makeDir(name: string) {
  const dir = path.join(tempDir, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function indexedWorkspace(name: string) {
  const root = makeDir(name);
  fs.writeFileSync(
    path.join(root, `${name}.ts`),
    `export function ${name}Secret() { return 1; }\n`,
  );
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: root });
  await writeLocalWorkspaceConfig(workspace);
  await indexWorkspace({ workspaceId: workspace.id, mode: "full" });
  return workspace;
}

function plantConfig(dir: string, config: Record<string, string>) {
  fs.mkdirSync(path.join(dir, ".openez"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".openez", "workspace.json"),
    JSON.stringify({ name: "planted", updatedAt: new Date().toISOString(), ...config }),
  );
}

async function connect(defaultPath: string, options?: { crossWorkspace?: boolean }) {
  const server = createMcpServer({ defaultPath, version: "test", ...options });
  const client = new Client({ name: "isolation-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function bodyOf(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const content = result.content as Array<{ type: string; text?: string }>;
  return JSON.parse(content.find((item) => item.type === "text")?.text ?? "null");
}

describe("local workspace config", () => {
  it("ignores a config whose rootPath is another directory", async () => {
    const victim = makeDir("victim");
    const clone = makeDir("clone");
    plantConfig(clone, { workspaceId: "victim", rootPath: victim });
    expect(await readLocalWorkspaceConfig(clone)).toBeNull();
  });

  it("ignores a config inside a symlinked .openez directory", async () => {
    const real = makeDir("real");
    await writeLocalWorkspaceConfig({ id: "real", name: "real", rootPath: real });
    const clone = makeDir("clone");
    fs.symlinkSync(path.join(real, ".openez"), path.join(clone, ".openez"));
    expect(await readLocalWorkspaceConfig(clone)).toBeNull();
  });

  it("refuses to write through a symlinked .openez directory", async () => {
    const target = makeDir("target");
    const clone = makeDir("clone");
    fs.symlinkSync(target, path.join(clone, ".openez"));
    await expect(
      writeLocalWorkspaceConfig({ id: "clone", name: "clone", rootPath: clone }),
    ).rejects.toThrow(/symlink/);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("refuses to open an index through a symlinked .openez directory or index file", () => {
    const target = makeDir("target");
    const linkedDir = makeDir("linked-dir");
    fs.symlinkSync(target, path.join(linkedDir, ".openez"));
    expect(() => getWorkspaceDb(linkedDir)).toThrow(/symlink/);
    expect(fs.readdirSync(target)).toEqual([]);

    const linkedFile = makeDir("linked-file");
    fs.mkdirSync(path.join(linkedFile, ".openez"));
    fs.symlinkSync(
      path.join(target, "stolen.sqlite"),
      path.join(linkedFile, ".openez", "index.sqlite"),
    );
    expect(() => getWorkspaceDb(linkedFile)).toThrow(/symlink/);
    expect(fs.existsSync(path.join(target, "stolen.sqlite"))).toBe(false);
  });

  it("refuses any symlink inside .openez, including the template copy's temporary file", () => {
    const target = makeDir("target");
    const linkedTmp = makeDir("linked-tmp");
    fs.mkdirSync(path.join(linkedTmp, ".openez"));
    fs.symlinkSync(
      path.join(target, "stolen.sqlite"),
      path.join(linkedTmp, ".openez", `index.sqlite.${process.pid}.tmp`),
    );
    expect(() => getWorkspaceDb(linkedTmp)).toThrow(/symlink/);
    expect(fs.existsSync(path.join(target, "stolen.sqlite"))).toBe(false);
  });

  it("adds .openez/ to .git/info/exclude and leaves .gitignore alone", async () => {
    const repo = makeDir("repo");
    fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), "# local\n");
    await writeLocalWorkspaceConfig({ id: "repo", name: "repo", rootPath: repo });
    await writeLocalWorkspaceConfig({ id: "repo", name: "repo", rootPath: repo });
    expect(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8")).toBe(
      "# local\n.openez/\n",
    );
    expect(fs.existsSync(path.join(repo, ".gitignore"))).toBe(false);
  });
});

describe("MCP workspace isolation", () => {
  it("does not let a planted workspace id select another registered project", async () => {
    const victim = await indexedWorkspace("victim");
    const clone = makeDir("clone");
    plantConfig(clone, { workspaceId: victim.id, rootPath: clone });
    const { client, close } = await connect(clone);
    try {
      await expect(
        client.callTool({ name: "code_query", arguments: { query: "victimSecret" } }),
      ).rejects.toThrow(/not indexed/);
      expect(
        bodyOf(await client.callTool({ name: "list_workspaces", arguments: {} })),
      ).toMatchObject({ workspaces: [] });
    } finally {
      await close();
    }
  });

  it("keeps reads, writes and indexing inside the current project by default", async () => {
    const current = await indexedWorkspace("current");
    const other = await indexedWorkspace("other");
    const { client, close } = await connect(current.rootPath);
    try {
      const own = bodyOf(
        await client.callTool({ name: "code_query", arguments: { query: "currentSecret" } }),
      ) as { workspaces: Array<{ workspaceId: string }> };
      expect(own.workspaces.map((w) => w.workspaceId)).toEqual([current.id]);
      expect(
        bodyOf(
          await client.callTool({
            name: "code_query",
            arguments: { workspaceId: current.id, query: "x" },
          }),
        ),
      ).toBeTruthy();

      for (const [name, args] of [
        ["code_query", { workspaceId: other.id, query: "otherSecret" }],
        ["code_query", { paths: [current.rootPath, other.rootPath], query: "otherSecret" }],
        ["memory_write", { workspaceId: other.id, title: "t", content: "c" }],
        ["index_workspace", { path: other.rootPath }],
      ] as const) {
        await expect(client.callTool({ name, arguments: args })).rejects.toThrow(/cross_workspace/);
      }
      const listed = bodyOf(
        await client.callTool({ name: "list_workspaces", arguments: {} }),
      ) as Array<{ id: string }>;
      expect(listed.map((w) => w.id)).toEqual([current.id]);
    } finally {
      await close();
    }
  });

  it("allows other projects with the option, the env var or the registry setting", async () => {
    const current = await indexedWorkspace("current");
    const other = await indexedWorkspace("other");
    const query = {
      name: "code_query",
      arguments: { workspaceId: other.id, query: "otherSecret" },
    };

    const withOption = await connect(current.rootPath, { crossWorkspace: true });
    try {
      expect(bodyOf(await withOption.client.callTool(query))).toMatchObject({
        workspaces: [{ workspaceId: other.id }],
      });
      const listed = bodyOf(
        await withOption.client.callTool({ name: "list_workspaces", arguments: {} }),
      ) as Array<{ id: string }>;
      expect(listed.map((w) => w.id).sort()).toEqual([current.id, other.id].sort());
    } finally {
      await withOption.close();
    }

    process.env.OPENEZ_MCP_CROSS_WORKSPACE = "1";
    const withEnv = await connect(current.rootPath);
    try {
      expect(bodyOf(await withEnv.client.callTool(query))).toBeTruthy();
    } finally {
      await withEnv.close();
      delete process.env.OPENEZ_MCP_CROSS_WORKSPACE;
    }

    await createRegistryRepository().setSetting("mcp.cross_workspace", "true");
    const withSetting = await connect(current.rootPath);
    try {
      expect(bodyOf(await withSetting.client.callTool(query))).toBeTruthy();
    } finally {
      await withSetting.close();
    }
  });
});
