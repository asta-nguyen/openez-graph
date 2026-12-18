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
 * Rust calls through a receiver whose type the source states: a struct
 * field (`self.store.f()` with `store: Store`, `Box<Store>`, `&'a Store`)
 * and a typed local (`let s = Store::new()`, `let s: Store = …`,
 * `let s = Store;`). Generic, external or unknown types give no new edge.
 * Edge sets are exact; the WASM path must agree with native.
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
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-rsfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-rsfield-ws-"));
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

const CARGO = '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n';
const STORE_RS = `pub struct Store;

impl Store {
    pub fn new() -> Self {
        Store
    }
    pub fn persist(&self) {}
    pub fn flush(&self) {}
    pub fn save(&self) {}
}
`;
const CACHE_RS = `pub struct Cache;

impl Cache {
    pub fn save(&self) {}
    pub fn clear(&self) {}
}
`;

describe("rust calls through typed receivers", () => {
  test("fields and typed locals link to the declared type", async () => {
    const edges = await edgesOnBothPaths({
      "Cargo.toml": CARGO,
      "src/lib.rs": "mod cache;\nmod service;\nmod store;\n",
      "src/store.rs": STORE_RS,
      "src/cache.rs": CACHE_RS,
      "src/service.rs": `use crate::cache::Cache;
use crate::store::Store;

pub struct Service<'a> {
    store: Store,
    pub(crate) cache: Box<Cache>,
    other: crate::store::Store,
    borrowed: &'a Cache,
}

impl<'a> Service<'a> {
    pub fn run(&self) {
        self.store.persist();
        self.cache.save();
        self.other.flush();
        self.borrowed.clear();
        self.check();
        let s = Store::new();
        s.flush();
        let t: Store = make();
        t.persist();
        let u = Store;
        u.save();
    }
    fn check(&self) {}
}

fn make() -> Store {
    Store::new()
}
`,
    });
    expect(edges).toEqual([
      "Service<'a>::run -> src/cache.rs#Cache::clear",
      "Service<'a>::run -> src/cache.rs#Cache::save",
      "Service<'a>::run -> src/service.rs#Service<'a>::check",
      "Service<'a>::run -> src/service.rs#make",
      "Service<'a>::run -> src/store.rs#Store::flush",
      "Service<'a>::run -> src/store.rs#Store::new",
      "Service<'a>::run -> src/store.rs#Store::persist",
      "Service<'a>::run -> src/store.rs#Store::save",
      "make -> src/store.rs#Store::new",
    ]);
  });

  test("the same method name on two types links by field type", async () => {
    const edges = await edgesOnBothPaths({
      "Cargo.toml": CARGO,
      "src/lib.rs": "mod cache;\nmod service;\nmod store;\n",
      "src/store.rs": STORE_RS,
      "src/cache.rs": CACHE_RS,
      "src/service.rs": `use crate::cache::Cache;
use crate::store::Store;

pub struct Service {
    store: Store,
    cache: Cache,
}

impl Service {
    pub fn run(&self) {
        self.store.save();
        self.cache.save();
    }
}
`,
    });
    expect(edges).toEqual([
      "Service::run -> src/cache.rs#Cache::save",
      "Service::run -> src/store.rs#Store::save",
    ]);
  });

  test("generic, external, wrapped-std and unknown field types give no edge", async () => {
    const edges = await edgesOnBothPaths({
      "Cargo.toml": CARGO,
      "src/lib.rs": "mod cache;\nmod service;\nmod store;\n",
      "src/store.rs": STORE_RS,
      "src/cache.rs": CACHE_RS,
      "src/service.rs": `use crate::cache::Cache;
use crate::store::Store;
use other_crate::Remote;

pub struct Service<T> {
    value: T,
    list: Vec<Store>,
    maybe: Option<Cache>,
    remote: Remote,
    shared: std::rc::Rc<Cache>,
}

impl<T> Service<T> {
    pub fn run(&self) {
        self.value.save();
        self.list.save();
        self.maybe.clear();
        self.remote.save();
        self.shared.clone();
        self.missing.save();
    }
}

pub enum Kind {
    Store,
}

impl Kind {
    pub fn pick(&self) {
        let v = Kind::Store;
        v.flush();
    }
}
`,
    });
    expect(edges).toEqual([]);
  });
});
