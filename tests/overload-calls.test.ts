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
 * Calls to overloaded Java, C# and C++ functions pick their target by
 * argument count: a call links to every overload whose parameter range fits
 * the arguments it passes (varargs, `params`, defaults and C++ `...`
 * included), and a call that sits inside one of several same-named callers
 * leaves from that caller. Overloads with the same count all stay linked,
 * and the edge records how many there were. Nodes print as `label#n`, the
 * n-th symbol with that label in declaration order. The WASM path must
 * agree with native.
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
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-overload-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-overload-ws-"));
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
  const repo = createWorkspaceRepository(workspaceRoot);
  const nodes = await repo.queryRaw(
    "SELECT id, label, metadata FROM graph_nodes WHERE type = 'symbol' ORDER BY rowid",
  );
  const names = new Map<string, string>();
  const seen = new Map<string, number>();
  for (const node of nodes) {
    const file = JSON.parse(node.metadata as string).filePath as string;
    const key = `${file}\0${node.label}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    names.set(node.id as string, `${node.label}#${n}`);
  }
  const rows = await repo.queryRaw(
    "SELECT from_node_id AS f, to_node_id AS t, metadata FROM graph_edges WHERE type = 'calls'",
  );
  closeAllWorkspaceDbs();
  closeRegistryDb();
  const edges = new Set<string>();
  for (const row of rows) {
    const from = names.get(row.f as string);
    const to = names.get(row.t as string);
    if (!from || !to) continue;
    const overloads = JSON.parse((row.metadata as string) || "{}").overloads as number | undefined;
    edges.add(`${from} -> ${to}${overloads ? ` (of ${overloads})` : ""}`);
  }
  return [...edges].sort();
}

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

describe("overloaded calls resolve by argument count", () => {
  test("java", async () => {
    const edges = await edgesOnBothPaths({
      "src/app/Store.java": `package app;

public class Store {
    public void save() {}
    public void save(int a) {}
    public void save(int a, int b) {}
    public void log(String fmt, Object... args) {}
    public void log(int level) {}
    public void put(int a) {}
    public void put(String s) {}
}
`,
      "src/app/Service.java": `package app;

public class Service {
    private Store store;

    void run() {
        store.save(1, 2);
        store.log("x", 1, 2);
        store.put(3);
        store.save(1, 2, 3);
    }

    void go() { go(1); }
    void go(int a) { store.save(); }
}
`,
    });
    expect(edges).toEqual([
      "Service::go#1 -> Service::go#2",
      "Service::go#2 -> Store::save#1",
      "Service::run#1 -> Store::log#1",
      "Service::run#1 -> Store::put#1 (of 2)",
      "Service::run#1 -> Store::put#2 (of 2)",
      "Service::run#1 -> Store::save#3",
    ]);
  });

  test("csharp", async () => {
    const edges = await edgesOnBothPaths({
      "src/Store.cs": `namespace App;

public class Store
{
    public void Save() { }
    public void Save(int a, int b = 0) { }
    public void Save(int a, int b, int c) { }
    public void Log(string fmt, params object[] args) { }
    public void Log(int level, int code) { }
}
`,
      "src/Service.cs": `namespace App;

public class Service
{
    private Store _store;

    public void Run()
    {
        _store.Save(1);
        _store.Log("x", 1, 2, 3);
    }

    public void Both() { _store.Log(1, 2); }

    public void Go() { Go(1); }
    public void Go(int a) { _store.Save(1, 2, 3); }
}
`,
    });
    expect(edges).toEqual([
      "Service::Both#1 -> Store::Log#1 (of 2)",
      "Service::Both#1 -> Store::Log#2 (of 2)",
      "Service::Go#1 -> Service::Go#2",
      "Service::Go#2 -> Store::Save#3",
      "Service::Run#1 -> Store::Log#1",
      "Service::Run#1 -> Store::Save#2",
    ]);
  });

  test("cpp", async () => {
    const edges = await edgesOnBothPaths({
      "src/store.hpp": `#pragma once
class Store {
public:
  void save() {}
  void save(int a, int b = 0) {}
  void save(int a, int b, int c) {}
  void log(const char* fmt, ...) {}
  void put(int a) {}
  void put(double d) {}
};
`,
      "src/service.cpp": `#include "store.hpp"
int area(int w) { return w; }
int area(int w, int h) { return w * h; }

class Service {
  Store store;
public:
  void run() {
    store.save(1);
    store.log("x", 1, 2);
    store.put(1);
    area(2, 3);
  }
  void go() { go(1); }
  void go(int a) { store.save(); }
};
`,
    });
    expect(edges).toEqual([
      "Service::go#1 -> Service::go#2",
      "Service::go#2 -> Store::save#1",
      "Service::run#1 -> Store::log#1",
      "Service::run#1 -> Store::put#1 (of 2)",
      "Service::run#1 -> Store::put#2 (of 2)",
      "Service::run#1 -> Store::save#2",
      "Service::run#1 -> area#2",
    ]);
  });
  test("cpp: a declaration and a definition with different parameter counts are two overloads", async () => {
    const edges = await edgesOnBothPaths({
      "src/math.cpp": `int scale(int a);
int pad(int a, int b = 0);
int scale(int a, int b) { return a * b; }
int pad(int a, int b) { return a + b; }
int use() { return scale(4) + pad(1); }
`,
    });
    expect(edges).toEqual(["use#1 -> pad#2", "use#1 -> scale#1"]);
  });
  test("cpp: an overloaded caller types its receiver from its own body", async () => {
    const edges = await edgesOnBothPaths({
      "src/shapes.cpp": `struct Box { void open() {} };
struct Bag { void zip() {} };
void pack(int n) { Box x; x.open(); }
void pack(double d) { Bag x; x.zip(); }
`,
    });
    expect(edges).toEqual(["pack#1 -> Box::open#1", "pack#2 -> Bag::zip#1"]);
  });
  test("a caller that calls an overload for certain is not marked by its ambiguous calls", async () => {
    const edges = await edgesOnBothPaths({
      "src/app/Sum.java": `package app;

public class Sum {
    static int add(int a) { return a; }
    static int add(int... xs) { return 0; }
    static int go() { return add(1, 2) + add(1); }
}
`,
    });
    expect(edges).toEqual(["Sum::go#1 -> Sum::add#1 (of 2)", "Sum::go#1 -> Sum::add#2"]);
  });
});
