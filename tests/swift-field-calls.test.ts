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
 * Swift calls through a stored property whose type the source declares (`let store: Store`, `var cache = Cache()`) link to that type's method even when another type has a method of the same name.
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
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-swiftfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-swiftfield-ws-"));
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
  "Sources/Store.swift": lines(
    "class Store {",
    "    func save() {}",
    "",
    "    func save(_ x: Int) {}",
    "}",
  ),
  "Sources/Cache.swift": lines("class Cache {", "    func save() {}", "}"),
};

describe("swift calls through a property with a declared type", () => {
  test("stored properties pick their own class", async () => {
    const edges = await callEdgesTo("save", {
      ...CLASSES,
      "Sources/Service.swift": lines(
        "class Service {",
        "    let store: Store",
        "    var cache = Cache()",
        "    var backup: Store?",
        "",
        "    init(store: Store) {",
        "        self.store = store",
        "    }",
        "",
        "    func run() {",
        "        store.save()",
        "        self.cache.save()",
        "    }",
        "",
        "    func more() {",
        "        backup?.save()",
        "    }",
        "}",
      ),
    });
    expect(edges).toEqual([
      "Sources/Service.swift#Service::more -> Sources/Store.swift#Store::save",
      "Sources/Service.swift#Service::run -> Sources/Cache.swift#Cache::save",
      "Sources/Service.swift#Service::run -> Sources/Store.swift#Store::save",
    ]);
  });

  test("no edge when a parameter, closure parameter or generic type decides the name", async () => {
    const edges = await callEdgesTo("save", {
      ...CLASSES,
      "Sources/Service.swift": lines(
        "class Service<Item> {",
        "    let store: Store = Store()",
        "    let item: Item",
        "    let unknown = makeStore()",
        "",
        "    func put(store: Cache) {",
        "        store.save()",
        "    }",
        "",
        "    func each() {",
        "        items.forEach { store in store.save() }",
        "    }",
        "",
        "    func other() {",
        "        item.save()",
        "        unknown.save()",
        "    }",
        "}",
      ),
    });
    expect(edges).toEqual([]);
  });
});
