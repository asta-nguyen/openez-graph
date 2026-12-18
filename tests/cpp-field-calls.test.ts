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
import {
  indexWorkspace,
  resetNativeParserCache,
  resolveNativeParser,
} from "../packages/indexer/src/index-workspace";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { rmTempDir } from "./helpers/temp-cleanup";

/**
 * C++ calls through a receiver whose type the source states: a member
 * (`store.f()`, `this->cache->f()`), a typed local or parameter
 * (`Store s; s.f()`, `auto t = Store(); t.f()`). Unknown receivers, smart
 * pointers, template parameters, base-class members and shadowed names give
 * no edge. Edge sets are exact; the WASM path must agree with native.
 */

const cleanups: Array<() => void> = [];

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  for (const cleanup of cleanups.splice(0)) cleanup();
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.EMBEDDING_PROVIDER;
  delete process.env.OPENEZ_NATIVE;
  resetNativeParserCache();
});

async function callEdges(files: Record<string, string>): Promise<string[]> {
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-cppfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-cppfield-ws-"));
  cleanups.push(() => {
    rmTempDir(registryRoot);
    rmTempDir(workspaceRoot);
  });
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
  process.env.EMBEDDING_PROVIDER = "none";
  closeRegistryDb();
  closeAllWorkspaceDbs();
  resetNativeParserCache();
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(workspaceRoot, rel)), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, rel), content);
  }
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  await indexWorkspace({ workspaceId: workspace.id });
  await ensureGraphReady(workspace.id);
  const rows = await createWorkspaceRepository(workspaceRoot).queryRaw(
    `SELECT sf.label AS fromLabel, st.label AS toLabel, st.metadata AS toMeta
       FROM graph_edges e
       JOIN graph_nodes sf ON sf.id = e.from_node_id
       JOIN graph_nodes st ON st.id = e.to_node_id
      WHERE e.type = 'calls' AND sf.type = 'symbol' AND st.type = 'symbol'`,
  );
  closeAllWorkspaceDbs();
  closeRegistryDb();
  return rows
    .map((r) => {
      const toFile = JSON.parse(r.toMeta as string).filePath as string;
      return `${r.fromLabel} -> ${toFile}#${r.toLabel}`;
    })
    .sort();
}

/** Edges from the native parser, checked equal on the WASM path. */
async function edgesOnBothPaths(files: Record<string, string>): Promise<string[]> {
  const edges = await callEdges(files);
  if (resolveNativeParser()) {
    process.env.OPENEZ_NATIVE = "0";
    const fallback = await callEdges(files);
    delete process.env.OPENEZ_NATIVE;
    resetNativeParserCache();
    expect(fallback).toEqual(edges);
  }
  return edges;
}

const STORE_H = `#pragma once
namespace app {
class Store {
public:
  void persist();
  void flush();
};
class Cache {
public:
  void save() {}
  void clear() {}
};
class Disk {
public:
  void save() {}
};
}
`;

describe("cpp calls through typed receivers", () => {
  test("members, this-members, locals and parameters link to the declared type", async () => {
    const edges = await edgesOnBothPaths({
      "src/store.hpp": STORE_H,
      "src/store.cpp":
        '#include "store.hpp"\nnamespace app {\nvoid Store::persist() {}\nvoid Store::flush() {}\n}\n',
      "src/service.hpp": `#pragma once
#include "store.hpp"
namespace app {
class Service {
  Store store;
  Cache* cache = nullptr;
  Disk disk;
public:
  explicit Service(Store& st) : store(st) { store.flush(); }
  void run();
  void inClass() {
    this->cache->save();
    disk.save();
    check();
  }
  void check() {}
};
}
`,
      "src/service.cpp": `#include "service.hpp"
namespace app {
void Service::run() {
  store.persist();
  this->store.flush();
  cache->clear();
  Store s;
  s.flush();
  auto t = Store();
  t.persist();
  auto* q = new Cache;
  q->clear();
}
}
void helper(const app::Disk& d) {
  d.save();
}
`,
    });
    expect(edges).toEqual([
      "app::Service::Service -> src/store.hpp#app::Store::flush",
      "app::Service::inClass -> src/service.hpp#app::Service::check",
      "app::Service::inClass -> src/store.hpp#app::Cache::save",
      "app::Service::inClass -> src/store.hpp#app::Disk::save",
      "app::Service::run -> src/store.hpp#app::Cache::clear",
      "app::Service::run -> src/store.hpp#app::Store::flush",
      "app::Service::run -> src/store.hpp#app::Store::persist",
      "helper -> src/store.hpp#app::Disk::save",
    ]);
  });

  test("the same method name on two classes links by receiver type", async () => {
    const edges = await edgesOnBothPaths({
      "src/store.hpp": STORE_H,
      "src/service.cpp": `#include "store.hpp"
using namespace app;
class Service {
  app::Cache cache;
  app::Disk* disk;
public:
  void run() {
    cache.save();
    this->disk->save();
  }
};
`,
    });
    expect(edges).toEqual([
      "Service::run -> src/store.hpp#app::Cache::save",
      "Service::run -> src/store.hpp#app::Disk::save",
    ]);
  });

  test("a local declared after a string holding // still shadows the field", async () => {
    const edges = await edgesOnBothPaths({
      "src/store.hpp": STORE_H,
      "src/service.cpp": `#include "store.hpp"
using namespace app;
class Service {
  app::Disk x;
public:
  void run() {
    const char* url = "https://example.com"; Cache x;
    x.save();
  }
};
`,
    });
    // The local `x` hides the `Disk` field, so nothing links to `Disk::save`.
    expect(edges).toEqual([]);
  });

  test("unknown, ambiguous or shadowed receivers give no edge", async () => {
    const edges = await edgesOnBothPaths({
      "src/store.hpp": STORE_H,
      "src/service.cpp": `#include "store.hpp"
#include <memory>
#include <vector>
using namespace app;
Cache global;
template <typename T>
class Holder {
  T value;
  void run() { value.save(); }
};
struct Base { Cache inherited; };
class Service : public Base {
  Cache cache;
  std::unique_ptr<Cache> owned;
  std::vector<Cache> many;
  Cache items[2];
public:
  void smart() { owned->save(); items.save(); }
  void base() { inherited.save(); global.clear(); }
  void shadow() {
    { Disk cache; cache.save(); }
    cache.clear();
  }
  void missed() {
    auto [a, cache] = pair();
    cache.save();
    auto fn = [cache = Disk()]() { cache.save(); };
    auto made = make();
    made.clear();
  }
  void unknownParam(Unknown u) { u.save(); }
};
`,
    });
    expect(edges).toEqual([]);
  });

  test("overloaded targets resolve by argument count", async () => {
    const edges = await edgesOnBothPaths({
      "src/store.hpp":
        "#pragma once\nclass Store {\npublic:\n  void save();\n  void save(int x);\n  void put(int a);\n  void put(double d);\n  void load() {}\n};\n",
      "src/service.cpp":
        '#include "store.hpp"\nclass Service {\n  Store store;\npublic:\n  void run() {\n    store.save();\n    store.put(1, 2);\n    store.load();\n  }\n};\n',
    });
    // save() fits only the no-argument overload; put(1, 2) fits neither.
    expect(edges).toEqual([
      "Service::run -> src/store.hpp#Store::load",
      "Service::run -> src/store.hpp#Store::save",
    ]);
  });
});
