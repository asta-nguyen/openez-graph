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
 * C# calls through a receiver whose declared type the file states: a field or
 * property (`_store.M()`, `this._store.M()`), a primary-constructor,
 * constructor, method or typed lambda parameter, a typed local,
 * `var x = new T()`, `T x = new()`, a foreach or using variable. Untyped
 * binders, `out var`/pattern variables, members of types with a base list or
 * `partial` parts, and type parameters give no edge. Edge sets are exact; the
 * WASM path must agree with native.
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
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-csfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-csfield-ws-"));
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
  "src/Store.cs":
    "namespace App;\n\npublic class Store\n{\n    public void Persist() { }\n    public void Flush() { }\n    public void Save() { }\n}\n",
  "src/Cache.cs":
    "namespace App;\n\npublic class Cache\n{\n    public void Save() { }\n    public void Clear() { }\n}\n",
};

/** Edges leaving `owner`, minus anything else in the workspace. */
function from(edges: string[], owner: string): string[] {
  return edges.filter((e) => e.startsWith(`${owner}::`));
}

describe("csharp calls through typed receivers", () => {
  test("fields, properties, locals and parameters link to the declared type", async () => {
    const edges = await edgesOnBothPaths({
      ...TYPES,
      "src/Service.cs": `using System.Collections.Generic;

namespace App;

public class Service
{
    private readonly Store _store = new Store();
    private readonly Cache _cache;
    public Store Backup { get; set; }

    public Service(Cache cache)
    {
        _cache = cache;
        cache.Clear();
    }

    public void Run(Store param)
    {
        _store.Persist();
        this._cache.Save();
        Backup.Flush();
        param.Flush();
        var inferred = new Cache();
        inferred.Clear();
        Store targetTyped = new();
        targetTyped.Save();
        Check();
    }

    public void Loops(List<Store> stores)
    {
        foreach (Store s in stores)
        {
            s.Persist();
        }
        using var u = new Cache();
        u.Save();
        stores.ForEach((Store t) => t.Save());
    }

    private void Check() { }
}
`,
    });
    expect(from(edges, "Service")).toEqual([
      "Service::Loops -> Cache::Save",
      "Service::Loops -> Store::Persist",
      "Service::Loops -> Store::Save",
      "Service::Run -> Cache::Clear",
      "Service::Run -> Cache::Save",
      "Service::Run -> Service::Check",
      "Service::Run -> Store::Flush",
      "Service::Run -> Store::Persist",
      "Service::Run -> Store::Save",
      "Service::Service -> Cache::Clear",
    ]);
  });

  test("the same method name on two classes links to each receiver's class", async () => {
    const edges = await edgesOnBothPaths({
      ...TYPES,
      "src/Service.cs": `namespace App;

public class Service(Cache cache)
{
    private readonly Store _store = new Store();

    public void Run()
    {
        _store.Save();
        cache.Save();
    }
}
`,
    });
    expect(from(edges, "Service")).toEqual([
      "Service::Run -> Cache::Save",
      "Service::Run -> Store::Save",
    ]);
  });

  test("a local shadows a field of another type", async () => {
    const edges = await edgesOnBothPaths({
      ...TYPES,
      "src/Service.cs": `namespace App;

public class Service
{
    private Store store;

    public void Run()
    {
        Cache store = new Cache();
        store.Clear();
    }
}
`,
    });
    expect(from(edges, "Service")).toEqual(["Service::Run -> Cache::Clear"]);
  });

  test("overloaded targets resolve by argument count", async () => {
    const edges = await edgesOnBothPaths({
      "src/Store.cs":
        "namespace App;\n\npublic class Store\n{\n    public void Save() { }\n    public void Save(int x) { }\n    public void Put(int a) { }\n    public void Put(string s) { }\n}\n",
      "src/Service.cs":
        "namespace App;\n\npublic class Service\n{\n    private Store _store;\n\n    public void Run() { _store.Save(); _store.Put(1, 2); }\n}\n",
    });
    // Save() fits only the no-argument overload; Put(1, 2) fits neither.
    expect(from(edges, "Service")).toEqual(["Service::Run -> Store::Save"]);
  });

  test("unknown or ambiguous receivers give no edge", async () => {
    const edges = await edgesOnBothPaths({
      ...TYPES,
      "src/Base.cs": "namespace App;\n\npublic class Base\n{\n    protected Store _store;\n}\n",
      "src/Child.cs": `namespace App;

public class Child : Base
{
    public void Run() { _store.Persist(); }
}
`,
      "src/Part.cs": `namespace App;

public partial class Part
{
    public void Run() { _cache.Clear(); }
}
`,
      "src/PartFields.cs": `namespace App;

public partial class Part
{
    private Cache _cache;
}
`,
      "src/Generic.cs": `namespace App;

public class Generic<Store>
{
    private Store _store;

    public void Run() { _store.Persist(); }
}
`,
      "src/Service.cs": `using System.Collections.Generic;

namespace App;

public class Service
{
    private Store store;

    private bool TryMake(out Cache made) { made = null; return false; }

    public void Untyped(List<Cache> caches)
    {
        caches.ForEach(store => store.Clear());
        TryMake(out var store);
        store.Save();
    }

    public void Pattern(object o)
    {
        if (!(o is Cache store)) return;
        store.Save();
    }

    public void LocalFunction()
    {
        Cache store = new Cache();
        void Inner() { store.Save(); }
        Inner();
    }
}
`,
    });
    expect(from(edges, "Child")).toEqual([]);
    expect(from(edges, "Part")).toEqual([]);
    expect(from(edges, "Generic")).toEqual([]);
    // The local function's `store` is the local `Cache`, never the `Store` field.
    expect(from(edges, "Service")).toEqual([
      "Service::LocalFunction -> Cache::Save",
      "Service::Untyped -> Service::TryMake",
    ]);
  });
});
