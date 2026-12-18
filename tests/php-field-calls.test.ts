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
 * PHP calls through `$this->property` whose class the source declares (a typed or promoted property, or one only ever assigned `new T()`) link to that class's method even when another class has a method of the same name.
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
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-phpfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-phpfield-ws-"));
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
  "src/Store.php": lines("<?php", "", "class Store", "{", "    public function save() {}", "}"),
  "src/Cache.php": lines("<?php", "", "class Cache", "{", "    public function save() {}", "}"),
};

describe("php calls through $this->property with a known type", () => {
  test("typed, promoted and new-assigned properties pick their own class", async () => {
    const edges = await callEdgesTo("save", {
      ...CLASSES,
      "src/Service.php": lines(
        "<?php",
        "",
        "class Service",
        "{",
        "    private Store $store;",
        "    private $cache;",
        "",
        "    public function __construct(private ?Store $backup, Store $store)",
        "    {",
        "        $this->store = $store;",
        "        $this->cache = new Cache();",
        "    }",
        "",
        "    public function run()",
        "    {",
        "        $this->store->save();",
        "        $this->cache->save();",
        "    }",
        "",
        "    public function more()",
        "    {",
        "        $this->backup?->save();",
        "    }",
        "}",
      ),
    });
    expect(edges).toEqual([
      "src/Service.php#Service::more -> src/Store.php#Store::save",
      "src/Service.php#Service::run -> src/Cache.php#Cache::save",
      "src/Service.php#Service::run -> src/Store.php#Store::save",
    ]);
  });

  test("no edge when the property's type is not certain", async () => {
    const edges = await callEdgesTo("save", {
      ...CLASSES,
      "src/Service.php": lines(
        "<?php",
        "",
        "use App\\Db\\Database as Store;",
        "",
        "class Service",
        "{",
        "    private Store $aliased;",
        "    private $mixed;",
        "    private $given;",
        "    private Cache $cache;",
        "",
        "    public function __construct($given)",
        "    {",
        "        $this->mixed = new Store();",
        "        $this->given = $given;",
        "    }",
        "",
        "    public function reset()",
        "    {",
        "        $this->mixed = new Cache();",
        "    }",
        "",
        "    public function run()",
        "    {",
        "        $this->aliased->save();",
        "        $this->mixed->save();",
        "        $this->given->save();",
        "        $helper = new class {",
        "            private $cache;",
        "            public function go() { $this->cache->save(); }",
        "        };",
        "    }",
        "}",
      ),
    });
    expect(edges).toEqual([]);
  });
});
