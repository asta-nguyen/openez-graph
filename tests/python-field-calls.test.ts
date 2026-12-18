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
import {
  indexWorkspace,
  resetNativeParserCache,
  resolveNativeParser,
} from "../packages/indexer/src/index-workspace";
import { rmTempDir } from "./helpers/temp-cleanup";

/**
 * Python calls through a receiver whose class is certain from the file
 * (`self.x.m()`, `x.m()`) link to that class's method; anything less certain
 * links nothing.
 * Each case is indexed through `indexWorkspace` + `ensureGraphReady` and the
 * `calls` edges between symbols are compared exactly. When a native binding
 * loads, the case repeats with `OPENEZ_NATIVE=0` and must match.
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
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-pyfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-pyfield-ws-"));
  cleanups.push(() => {
    rmTempDir(registryRoot);
    rmTempDir(workspaceRoot);
  });
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
  process.env.EMBEDDING_PROVIDER = "none";
  closeRegistryDb();
  closeAllWorkspaceDbs();
  resetNativeParserCache();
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
    .map((row) => {
      const fromFile = JSON.parse(row.fromMeta as string).filePath as string;
      const toFile = JSON.parse(row.toMeta as string).filePath as string;
      return `${fromFile}#${row.fromLabel} -> ${toFile}#${row.toLabel}`;
    })
    .sort();
}

/** Edges from `files`, checked identical on the fallback parser path. */
async function edgesOnBothPaths(files: Record<string, string>): Promise<string[]> {
  const edges = await callEdges(files);
  if (resolveNativeParser()) {
    process.env.OPENEZ_NATIVE = "0";
    const fallback = await callEdges(files);
    delete process.env.OPENEZ_NATIVE;
    resetNativeParserCache();
    expect(fallback, "fallback parser edges differ from native").toEqual(edges);
  }
  return edges;
}

/** Only edges leaving `caller` (a `file#Symbol` label). */
const from = (edges: string[], caller: string) =>
  edges.filter((edge) => edge.startsWith(`${caller} -> `)).map((edge) => edge.split(" -> ")[1]);

const STORE = `class Base:
    def inherited(self):
        pass


class Store(Base):
    def save(self):
        pass

    def persist(self):
        pass

    def flush(self):
        pass
`;

const CACHE = `class Cache:
    def save(self):
        pass
`;

const S = "app/service.py#";
const STORE_ = "app/store.py#Store::";

describe("python field and local calls", () => {
  test("field from __init__, local from a constructor, own method", async () => {
    const edges = await edgesOnBothPaths({
      "app/__init__.py": "",
      "app/store.py": STORE,
      "app/service.py": `from app.store import Store


class Service:
    def __init__(self):
        self.store = Store()

    def run(self):
        self.store.persist()
        self.check()
        s = Store()
        s.flush()

    def check(self):
        pass
`,
    });
    expect(from(edges, `${S}Service::run`).sort()).toEqual(
      [`${S}Service::check`, "app/store.py#Store", `${STORE_}flush`, `${STORE_}persist`].sort(),
    );
  });

  test("same method name on two classes links each field to its own class", async () => {
    const edges = await edgesOnBothPaths({
      "app/__init__.py": "",
      "app/store.py": STORE,
      "app/cache.py": CACHE,
      "app/service.py": `from app.cache import Cache
from app.store import Store


class Service:
    def __init__(self):
        self.store = Store()
        self.cache = Cache()

    def run(self):
        self.store.save()
        self.cache.save()
`,
    });
    expect(from(edges, `${S}Service::run`).sort()).toEqual(
      ["app/cache.py#Cache::save", `${STORE_}save`].sort(),
    );
  });

  test("annotations, dataclass fields, typed parameters and module-qualified types", async () => {
    const edges = await edgesOnBothPaths({
      "app/__init__.py": "",
      "app/store.py": STORE,
      "app/cache.py": CACHE,
      "app/service.py": `from dataclasses import dataclass, field
from typing import Optional

from app import store as store_mod
from app.cache import Cache
from app.store import Store


def make_store():
    return Store()


class Injected:
    def __init__(self, store: Store, cache: Optional[Cache] = None):
        self.store = store
        self.cache = cache

    def run(self, s: Store, n):
        self.store.save()
        self.cache.save()
        s.flush()
        n.flush()
        self.store.inherited()


@dataclass
class Fields:
    store: Store
    cache: Cache = field(default_factory=Cache)

    def run(self):
        self.store.persist()
        self.cache.save()
        local: Store = make_store()
        local.save()
        mod = store_mod.Store()
        mod.flush()
`,
    });
    expect(from(edges, `${S}Injected::run`).sort()).toEqual(
      ["app/cache.py#Cache::save", `${STORE_}flush`, `${STORE_}save`].sort(),
    );
    expect(from(edges, `${S}Fields::run`).sort()).toEqual(
      [
        "app/cache.py#Cache::save",
        `${S}make_store`,
        "app/store.py#Store",
        `${STORE_}flush`,
        `${STORE_}persist`,
        `${STORE_}save`,
      ].sort(),
    );
  });

  test("receivers whose type is not certain link nothing", async () => {
    const edges = await edgesOnBothPaths({
      "app/__init__.py": "",
      "app/store.py": STORE,
      "app/cache.py": CACHE,
      "app/service.py": `from app.cache import Cache
from app.store import Store


def make_store():
    return Store()


class Negative:
    def __init__(self):
        self.reset_me = Store()
        self.made = make_store()
        self.either = Store() if self else Cache()
        self.pair, self.other = Store(), Store()

    def reset(self):
        self.reset_me = None

    def run(self, items, n):
        self.reset_me.save()
        self.made.save()
        self.either.save()
        self.pair.save()
        self.other.save()
        n.save()
        for s in items:
            s.flush()
        t = Store()
        t = Cache()
        t.save()
        u = Store()
        u += 1
        u.save()
        w = Store().child
        w.save()
        v = Store()

        def inner():
            v.flush()

        inner()


class Dynamic:
    def __init__(self):
        self.store = Store()
        setattr(self, "store", None)

    def run(self):
        self.store.save()


class Property:
    def __init__(self):
        self._store = Store()

    @property
    def store(self):
        return self._store

    def run(self):
        self.store.save()


class Holder:
    def __init__(self):
        self.cache = Cache()


class Sub(Holder):
    def reset(self):
        self.cache = Store()

    def run(self):
        self.cache.save()


class Plain:
    def setup(self):
        pass


class Owned(Plain):
    def __init__(self):
        self.store = Store()

    def run(self):
        self.store.persist()


class Rebound:
    store = Store()

    @classmethod
    def reset(cls):
        cls.store = Cache()

    def run(self):
        self.store.save()
`,
    });
    // A classmethod rebinds `cls.store`, so the class-body type is unsure.
    expect(from(edges, `${S}Rebound::run`)).toEqual([]);
    // A base class in the file binds `self.cache` too, so its type is unsure.
    expect(from(edges, `${S}Sub::run`)).toEqual([]);
    // A base that never binds the attribute leaves the subclass's type certain.
    expect(from(edges, `${S}Owned::run`)).toEqual([`${STORE_}persist`]);
    // Only constructor calls and the nested function call remain.
    expect(from(edges, `${S}Negative::run`).sort()).toEqual(
      ["app/cache.py#Cache", "app/store.py#Store", `${S}Negative::run::inner`].sort(),
    );
    expect(from(edges, `${S}Negative::run::inner`)).toEqual([]);
    expect(from(edges, `${S}Dynamic::run`)).toEqual([]);
    expect(from(edges, `${S}Property::run`)).toEqual([]);
  });
});
