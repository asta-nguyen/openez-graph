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
 * Kotlin calls through a property whose class the source declares (`private val store: Store`, a primary-constructor `val`) link to that class's method even when another class has a method of the same name.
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
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-kotlinfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-kotlinfield-ws-"));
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
  "src/Store.kt": lines(
    "package app",
    "",
    "class Store {",
    "    fun save() {}",
    "",
    "    fun save(x: Int) {}",
    "}",
  ),
  "src/Cache.kt": lines("package app", "", "class Cache {", "    fun save() {}", "}"),
};

describe("kotlin calls through a field with a declared type", () => {
  test("property and primary-constructor property pick their own class", async () => {
    const edges = await callEdgesTo("save", {
      ...CLASSES,
      "src/Service.kt": lines(
        "package app",
        "",
        "class Service(private val cache: Cache) {",
        "    private val store: Store = Store()",
        "    private val other = Store()",
        "",
        "    fun run() {",
        "        store.save()",
        "        this.cache.save()",
        "    }",
        "",
        "    fun more() {",
        "        other.save()",
        "        cache?.save()",
        "        items.forEach { store.save() }",
        "    }",
        "",
        "    fun receiver() {",
        "        holder.apply { store.save() }",
        "        with(holder) { this.cache.save() }",
        "    }",
        "}",
      ),
    });
    expect(edges).toEqual([
      "src/Service.kt#Service::more -> src/Cache.kt#Cache::save",
      "src/Service.kt#Service::more -> src/Store.kt#Store::save",
      "src/Service.kt#Service::run -> src/Cache.kt#Cache::save",
      "src/Service.kt#Service::run -> src/Store.kt#Store::save",
    ]);
  });

  test("no edge when a local, a lambda receiver or another class decides the name", async () => {
    const edges = await callEdgesTo("save", {
      ...CLASSES,
      "src/Db.kt": lines("package app.db", "", "class Database {", "    fun save() {}", "}"),
      "src/Service.kt": lines(
        "package app",
        "",
        "import app.db.Database as Store",
        "",
        "class Service(cache: Cache) {",
        "    private val store: Store = Store()",
        "    private val unknown = makeStore()",
        "",
        "    fun shadowed(store: Cache) {",
        "        store.save()",
        "    }",
        "",
        "    fun aliased() {",
        "        store.save()",
        "    }",
        "",
        "    fun receiver() {",
        "        holder.apply { unknown.save() }",
        "        unknown.save()",
        "    }",
        "",
        "    class Nested {",
        "        fun run() { unknown.save() }",
        "    }",
        "}",
      ),
    });
    expect(edges).toEqual([]);
  });
});
