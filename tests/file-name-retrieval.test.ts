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
