import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, spyOn } from "bun:test";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";
import * as tsResolverModule from "../packages/indexer/src/typescript-resolver";
import { rmTempDir } from "./helpers/temp-cleanup";

const cleanups: Array<() => void> = [];

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  for (const cleanup of cleanups.splice(0)) cleanup();
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.EMBEDDING_PROVIDER;
});

describe("module specifier resolution cache", () => {
  it("resolves each importer/specifier pair at most once per graph build", async () => {
    const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-modcache-reg-"));
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-modcache-ws-"));
    cleanups.push(() => {
      rmTempDir(registryRoot);
      rmTempDir(workspaceRoot);
    });
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
    process.env.EMBEDDING_PROVIDER = "none";
    closeRegistryDb();
    closeAllWorkspaceDbs();

    fs.writeFileSync(
      path.join(workspaceRoot, "util.ts"),
      "export function helper() { return 1; }\nexport function other() { return 2; }\n",
    );
    // Repeated bindings to one resolved module and one unresolved external
    // package, plus repeated calls: the same pairs come up again and again.
    fs.writeFileSync(
      path.join(workspaceRoot, "main.ts"),
      [
        'import { helper } from "./util";',
        'import { other } from "no-such-package";',
        "export function run() { helper(); helper(); other(); other(); return helper(); }",
      ].join("\n"),
    );

    const original = tsResolverModule.createTypeScriptModuleResolver;
    const results = new Map<string, string | null>();
    let duplicates = 0;
    const spy = spyOn(tsResolverModule, "createTypeScriptModuleResolver").mockImplementation(
      (options) => {
        const real = original(options);
        const seen = new Map<string, string | null>();
        return {
          resolve(importer, specifier) {
            const key = `${importer}\0${specifier}`;
            const result = real.resolve(importer, specifier);
            if (seen.has(key)) duplicates++;
            seen.set(key, result);
            for (const [entryKey, entry] of seen) results.set(entryKey, entry);
            return result;
          },
        };
      },
    );
    try {
      const workspace = await createRegistryRepository().ensureWorkspace({
        rootPath: workspaceRoot,
      });
      await indexWorkspace({ workspaceId: workspace.id });
      await ensureGraphReady(workspace.id);
    } finally {
      spy.mockRestore();
    }

    expect(duplicates).toBe(0);
    // The graph really resolved (and the cache stored misses as well as hits).
    expect(results.get("main.ts\0./util")).toBe("util.ts");
    expect(results.get("main.ts\0no-such-package")).toBeNull();

    const calls = await createWorkspaceRepository(workspaceRoot).queryRaw(
      `SELECT count(*) AS c FROM graph_edges WHERE type = 'calls'`,
    );
    expect(Number(calls[0]?.c ?? 0)).toBeGreaterThan(0);
  });
});
