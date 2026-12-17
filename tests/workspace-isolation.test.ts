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
  findRegisteredWorkspace,
  findRegisteredWorkspaceAt,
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

/** The message of a failed tool call, which comes back as a result with `isError` set. */
function toolError(result: Awaited<ReturnType<Client["callTool"]>>): string {
  expect(result.isError).toBe(true);
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.find((item) => item.type === "text")?.text ?? "";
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

  it("does not follow a symlinked .git, info or exclude when writing the exclude entry", async () => {
    const outside = makeDir("outside");
    fs.mkdirSync(path.join(outside, "info"));
    fs.writeFileSync(path.join(outside, "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(outside, "target"), "keep\n");

    const linkedGit = makeDir("linked-git");
    fs.symlinkSync(outside, path.join(linkedGit, ".git"));
    await writeLocalWorkspaceConfig({ id: "a", name: "a", rootPath: linkedGit });

    const linkedInfo = makeDir("linked-info");
    fs.mkdirSync(path.join(linkedInfo, ".git"));
    fs.symlinkSync(path.join(outside, "info"), path.join(linkedInfo, ".git", "info"));
    await writeLocalWorkspaceConfig({ id: "b", name: "b", rootPath: linkedInfo });

    const linkedExclude = makeDir("linked-exclude");
    fs.mkdirSync(path.join(linkedExclude, ".git", "info"), { recursive: true });
    fs.symlinkSync(
      path.join(outside, "target"),
      path.join(linkedExclude, ".git", "info", "exclude"),
    );
    await writeLocalWorkspaceConfig({ id: "c", name: "c", rootPath: linkedExclude });

    expect(fs.readdirSync(path.join(outside, "info"))).toEqual([]);
    expect(fs.readFileSync(path.join(outside, "target"), "utf8")).toBe("keep\n");
  });

  it("creates .git/info when a repository has none", async () => {
    const repo = makeDir("repo");
    fs.mkdirSync(path.join(repo, ".git"));
    await writeLocalWorkspaceConfig({ id: "repo", name: "repo", rootPath: repo });
    expect(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8")).toBe(".openez/\n");
  });

  it("excludes .openez/ of a workspace below the repository root, anchored to its path", async () => {
    const repo = makeDir("repo");
    fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
    const nested = path.join(repo, "sub", "dir");
    fs.mkdirSync(nested, { recursive: true });
    await writeLocalWorkspaceConfig({ id: "nested", name: "nested", rootPath: nested });
    await writeLocalWorkspaceConfig({ id: "nested", name: "nested", rootPath: nested });
    expect(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8")).toBe(
      "/sub/dir/.openez/\n",
    );
  });

  it("writes a linked worktree's entry to the shared .git/info/exclude", async () => {
    const main = makeDir("main");
    const gitDir = path.join(main, ".git");
    fs.mkdirSync(path.join(gitDir, "info"), { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    const worktreeGitDir = path.join(gitDir, "worktrees", "wt");
    fs.mkdirSync(worktreeGitDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeGitDir, "HEAD"), "ref: refs/heads/wt\n");
    fs.writeFileSync(path.join(worktreeGitDir, "commondir"), "../..\n");
    const worktree = makeDir("wt");
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
    await writeLocalWorkspaceConfig({ id: "wt", name: "wt", rootPath: worktree });
    expect(fs.readFileSync(path.join(gitDir, "info", "exclude"), "utf8")).toBe(".openez/\n");
  });
});

describe("CLI workspace lookup", () => {
  it("uses a planted workspace id only when its registry entry is the same directory", async () => {
    const victim = await createRegistryRepository().ensureWorkspace({
      rootPath: makeDir("victim"),
    });
    const cloned = makeDir("cloned");
    plantConfig(cloned, { workspaceId: victim.id, rootPath: cloned });

    expect((await readLocalWorkspaceConfig(cloned))?.workspaceId).toBe(victim.id);
    expect(await findRegisteredWorkspaceAt(cloned)).toBeNull();
    expect((await findRegisteredWorkspaceAt(victim.rootPath))?.id).toBe(victim.id);

    const own = await createRegistryRepository().ensureWorkspace({ rootPath: cloned });
    expect((await findRegisteredWorkspaceAt(cloned))?.id).toBe(own.id);
  });

  it("falls back to the registry when workspace.json is not valid JSON", async () => {
    const root = makeDir("truncated");
    fs.mkdirSync(path.join(root, "src"));
    const own = await createRegistryRepository().ensureWorkspace({ rootPath: root });
    fs.mkdirSync(path.join(root, ".openez"), { recursive: true });
    fs.writeFileSync(path.join(root, ".openez", "workspace.json"), "{");

    expect(await readLocalWorkspaceConfig(root)).toBeNull();
    expect((await findRegisteredWorkspaceAt(root))?.id).toBe(own.id);
    expect((await findRegisteredWorkspace(root))?.id).toBe(own.id);
    // From a subfolder the broken hint is skipped like a missing one, instead of throwing.
    expect(await findRegisteredWorkspace(path.join(root, "src"))).toBeNull();

    // `null` is valid JSON but not a config, so it is no hint either.
    fs.writeFileSync(path.join(root, ".openez", "workspace.json"), "null");
    expect(await readLocalWorkspaceConfig(root)).toBeNull();
    expect((await findRegisteredWorkspace(root))?.id).toBe(own.id);
  });
});

describe("MCP workspace isolation", () => {
  it("does not let a planted workspace id select another registered project", async () => {
    const victim = await indexedWorkspace("victim");
    const clone = makeDir("clone");
    plantConfig(clone, { workspaceId: victim.id, rootPath: clone });
    const { client, close } = await connect(clone);
    try {
      expect(
        toolError(
          await client.callTool({ name: "code_query", arguments: { query: "victimSecret" } }),
        ),
      ).toMatch(/not indexed.*openez init/);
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
        expect(toolError(await client.callTool({ name, arguments: args }))).toMatch(
          /cross_workspace/,
        );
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
