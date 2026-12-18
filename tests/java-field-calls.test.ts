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
 * Java calls through a receiver whose declared type the file states: a field
 * (`store.m()`, `this.store.m()`), a record component, a constructor, method
 * or typed lambda parameter, a typed local, `var x = new T()`, a for-each,
 * resource or catch variable. Untyped binders, pattern variables, inherited
 * fields, type parameters and anonymous-class scopes give no edge. Edge sets
 * are exact; the WASM path must agree with native.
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
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-javafield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-javafield-ws-"));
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
    `SELECT sf.label AS fromLabel, st.label AS toLabel
       FROM graph_edges e
       JOIN graph_nodes sf ON sf.id = e.from_node_id
       JOIN graph_nodes st ON st.id = e.to_node_id
      WHERE e.type = 'calls' AND sf.type = 'symbol' AND st.type = 'symbol'`,
  );
  closeAllWorkspaceDbs();
  closeRegistryDb();
  return rows.map((r) => `${r.fromLabel} -> ${r.toLabel}`).sort();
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

const TYPES = {
  "src/app/Store.java":
    "package app;\n\npublic class Store {\n    public void persist() {}\n    public void flush() {}\n    public void save() {}\n}\n",
  "src/app/Cache.java":
    "package app;\n\npublic class Cache {\n    public void save() {}\n    public void clear() {}\n}\n",
};

/** Edges leaving `Service`, minus anything else in the workspace. */
function from(edges: string[], owner: string): string[] {
  return edges.filter((e) => e.startsWith(`${owner}::`));
}

describe("java calls through typed receivers", () => {
  test("fields, this-fields, locals and parameters link to the declared type", async () => {
    const edges = await edgesOnBothPaths({
      ...TYPES,
      "src/app/Service.java": `package app;

import java.util.List;

public class Service {
    private final Store store = new Store();
    private Cache cache;

    public Service(Cache injected) {
        this.cache = injected;
        injected.clear();
    }

    public void run(Store param) {
        store.persist();
        this.cache.save();
        param.flush();
        Store typed = new Store();
        typed.save();
        var inferred = new Cache();
        inferred.clear();
        check();
    }

    public void loops(List<Store> stores) {
        for (Store s : stores) {
            s.flush();
        }
        stores.forEach((Store t) -> t.save());
    }

    private void check() {}
}
`,
    });
    expect(from(edges, "Service")).toEqual([
      "Service::Service -> Cache::clear",
      "Service::loops -> Store::flush",
      "Service::loops -> Store::save",
      "Service::run -> Cache::clear",
      "Service::run -> Cache::save",
      "Service::run -> Service::check",
      "Service::run -> Store::flush",
      "Service::run -> Store::persist",
      "Service::run -> Store::save",
    ]);
  });

  test("the same method name on two classes links to each receiver's class", async () => {
    const edges = await edgesOnBothPaths({
      ...TYPES,
      "src/app/Service.java": `package app;

public class Service {
    private final Store store = new Store();
    private Cache cache;

    public void run() {
        store.save();
        this.cache.save();
    }
}
`,
    });
    expect(from(edges, "Service")).toEqual([
      "Service::run -> Cache::save",
      "Service::run -> Store::save",
    ]);
  });

  test("record components, try resources and catch parameters are typed", async () => {
    const edges = await edgesOnBothPaths({
      ...TYPES,
      "src/app/Holder.java": `package app;

public record Holder(Store store) {
    void run() {
        store.persist();
        try (Store r = new Store()) {
            r.flush();
        } catch (Exception e) {
            e.printStackTrace();
        }
    }
}
`,
    });
    expect(from(edges, "Holder")).toEqual([
      "Holder::run -> Store::flush",
      "Holder::run -> Store::persist",
    ]);
  });

  test("a local shadows a field of another type", async () => {
    const edges = await edgesOnBothPaths({
      ...TYPES,
      "src/app/Service.java": `package app;

public class Service {
    private Store store;

    public void run() {
        store.persist();
        Cache store = new Cache();
        store.clear();
    }
}
`,
    });
    expect(from(edges, "Service")).toEqual([
      "Service::run -> Cache::clear",
      "Service::run -> Store::persist",
    ]);
  });

  test("overloaded targets resolve by argument count", async () => {
    const edges = await edgesOnBothPaths({
      "src/app/Store.java":
        "package app;\n\npublic class Store {\n    public void save() {}\n    public void save(int x) {}\n    public void put(int a) {}\n    public void put(String s) {}\n}\n",
      "src/app/Service.java":
        "package app;\n\npublic class Service {\n    private Store store;\n\n    void run() {\n        store.save();\n        store.put(1, 2);\n    }\n}\n",
    });
    // save() fits only the no-argument overload; put(1, 2) fits neither.
    expect(from(edges, "Service")).toEqual(["Service::run -> Store::save"]);
  });

  test("unknown or ambiguous receivers give no edge", async () => {
    const edges = await edgesOnBothPaths({
      ...TYPES,
      "src/app/Base.java": "package app;\n\npublic class Base {\n    protected Store store;\n}\n",
      "src/app/Child.java": `package app;

public class Child extends Base {
    void run() {
        store.persist();
    }
}
`,
      "src/app/Generic.java": `package app;

public class Generic<Store> {
    private Store store;

    void run() {
        store.persist();
    }
}
`,
      "src/app/Service.java": `package app;

import java.util.List;

public class Service {
    private Store store;
    private Cache cache;

    Store make() { return null; }

    void untyped(List<Cache> caches) {
        caches.forEach(store -> store.save());
        var made = make();
        made.flush();
    }

    void pattern(Object o) {
        if (!(o instanceof Cache store)) {
            return;
        }
        store.save();
    }

    void anonymousVar() {
        var own = new Cache() {
            public void clear() {}
        };
        own.clear();
    }

    void anonymous() {
        Runnable r = new Runnable() {
            public void run() {
                cache.clear();
            }
        };
    }
}
`,
    });
    expect(from(edges, "Child")).toEqual([]);
    expect(from(edges, "Generic")).toEqual([]);
    expect(from(edges, "Service")).toEqual(["Service::untyped -> Service::make"]);
  });
});
