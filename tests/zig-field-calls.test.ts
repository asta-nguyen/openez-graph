import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";
import { rmTempDir } from "./helpers/temp-cleanup";

/**
 * Zig calls through `self.field` whose container field declares its type (`store: Store`) link to that type's method even when another type has a method of the same name.
 */

const cleanups: Array<() => void> = [];

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  for (const cleanup of cleanups.splice(0)) cleanup();
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.EMBEDDING_PROVIDER;
});

/** Index the files and return `file#caller -> file#callee` call edges into `method`. */
async function callEdgesTo(method: string, files: Record<string, string>): Promise<string[]> {
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-zigfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-zigfield-ws-"));
  cleanups.push(() => {
    rmTempDir(registryRoot);
    rmTempDir(workspaceRoot);
  });
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
  process.env.EMBEDDING_PROVIDER = "none";
  closeRegistryDb();
  closeAllWorkspaceDbs();
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(workspaceRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, file), content);
  }
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  await indexWorkspace({ workspaceId: workspace.id });
  await ensureGraphReady(workspace.id);
  const rows = await createWorkspaceRepository(workspaceRoot).queryRaw(
    `SELECT sf.label AS fromLabel, sf.metadata AS fromMeta,
            st.label AS toLabel, st.metadata AS toMeta
       FROM graph_edges e
       JOIN graph_nodes sf ON sf.id = e.from_node_id
       JOIN graph_nodes st ON st.id = e.to_node_id
      WHERE e.type = 'calls' AND sf.type = 'symbol' AND st.type = 'symbol'`,
  );
  return rows
    .filter((row) => (row.toLabel as string).endsWith(`::${method}`))
    .map((row) => {
      const fromFile = JSON.parse(row.fromMeta as string).filePath as string;
      const toFile = JSON.parse(row.toMeta as string).filePath as string;
      return `${fromFile}#${row.fromLabel} -> ${toFile}#${row.toLabel}`;
    })
    .sort();
}

const lines = (...text: string[]) => `${text.join("\n")}\n`;

const CLASSES = {
  "src/store.zig": lines(
    "pub const Store = struct {",
    "    pub fn save(self: *Store) void {",
    "        _ = self;",
    "    }",
    "};",
  ),
  "src/cache.zig": lines(
    "pub const Cache = struct {",
    "    pub fn save(self: *Cache) void {",
    "        _ = self;",
    "    }",
    "};",
  ),
};

describe("zig calls through self.field with a declared type", () => {
  test("fields of the receiver's container pick their own type", async () => {
    const edges = await callEdgesTo("save", {
      ...CLASSES,
      "src/service.zig": lines(
        'const Store = @import("store.zig").Store;',
        'const Cache = @import("cache.zig").Cache;',
        "",
        "pub const Service = struct {",
        "    store: Store,",
        "    cache: *Cache,",
        "    const Self = @This();",
        "",
        "    pub fn run(self: *Service) void {",
        "        self.store.save();",
        "        self.cache.save();",
        "    }",
        "",
        "    pub fn more(this: *const Self) void {",
        "        this.store.save();",
        "    }",
        "};",
      ),
    });
    expect(edges).toEqual([
      "src/service.zig#Service::more -> src/store.zig#Store::save",
      "src/service.zig#Service::run -> src/cache.zig#Cache::save",
      "src/service.zig#Service::run -> src/store.zig#Store::save",
    ]);
  });

  test("no edge for another value's fields or a renamed import", async () => {
    const edges = await callEdgesTo("save", {
      ...CLASSES,
      "src/db.zig": lines(
        "pub const Database = struct {",
        "    pub fn save(self: *Database) void {",
        "        _ = self;",
        "    }",
        "};",
      ),
      "src/service.zig": lines(
        'const Db = @import("db.zig").Database;',
        'const Store = @import("store.zig").Store;',
        'const Cache = @import("cache.zig").Cache;',
        "",
        "pub const Holder = struct {",
        "    cache: Cache,",
        "};",
        "",
        "pub const Service = struct {",
        "    db: Db,",
        "    store: Store,",
        "    cache: Cache,",
        "",
        "    pub fn run(self: *Service, holder: *Holder) void {",
        "        self.db.save();",
        "        holder.cache.save();",
        "        self.store.save();",
        "    }",
        "};",
      ),
    });
    // Only the control call, which proves the file was indexed. A leaked
    // `holder.cache` edge would add Cache::save, a target the control never has.
    expect(edges).toEqual(["src/service.zig#Service::run -> src/store.zig#Store::save"]);
  });
});
