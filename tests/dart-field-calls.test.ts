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
 * Dart calls through a field whose class the source declares (`final Store store = Store();`, `final Cache cache;`) link to that class's method even when another class has a method of the same name.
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
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-dartfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-dartfield-ws-"));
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
  "lib/store.dart": lines("class Store {", "  void save() {}", "}"),
  "lib/cache.dart": lines("class Cache {", "  void save() {}", "}"),
};

describe("dart calls through a field with a declared type", () => {
  test("typed and constructed fields pick their own class", async () => {
    const edges = await callEdgesTo("save", {
      ...CLASSES,
      "lib/service.dart": lines(
        "import 'store.dart';",
        "import 'cache.dart';",
        "",
        "class Service {",
        "  final Store store = Store();",
        "  final Cache cache;",
        "  var backup = Store();",
        "  Cache? spare;",
        "",
        "  Service(this.cache);",
        "",
        "  void run() {",
        "    store.save();",
        "    this.cache.save();",
        "  }",
        "",
        "  void more() {",
        "    backup.save();",
        "    spare?.save();",
        "  }",
        "}",
      ),
    });
    expect(edges).toEqual([
      "lib/service.dart#Service::more -> lib/cache.dart#Cache::save",
      "lib/service.dart#Service::more -> lib/store.dart#Store::save",
      "lib/service.dart#Service::run -> lib/cache.dart#Cache::save",
      "lib/service.dart#Service::run -> lib/store.dart#Store::save",
    ]);
  });

  test("no edge when a parameter, closure parameter or type parameter decides the name", async () => {
    const edges = await callEdgesTo("save", {
      ...CLASSES,
      "lib/service.dart": lines(
        "import 'store.dart';",
        "import 'cache.dart';",
        "",
        "class Service<T> {",
        "  final Store store = Store();",
        "  final T item;",
        "  final unknown = makeStore();",
        "",
        "  Service(this.item);",
        "",
        "  void put(Cache store) {",
        "    store.save();",
        "  }",
        "",
        "  void each() {",
        "    items.forEach((store) => store.save());",
        "  }",
        "",
        "  void other() {",
        "    item.save();",
        "    unknown.save();",
        "  }",
        "}",
      ),
    });
    expect(edges).toEqual([]);
  });
});
