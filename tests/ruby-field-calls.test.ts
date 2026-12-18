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
 * Ruby calls through a receiver whose class is certain from the file
 * (`@x.m`, local `x.m`, `T.new.m`) link to that class's method, and bare
 * method calls without parentheses (`check`) link like `check()`;
 * parameters, locals that shadow a method, are reassigned or also name a
 * block parameter, and anything less certain link nothing.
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
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-rbfield-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-rbfield-ws-"));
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

const STORE = `class Store
  def save
  end

  def persist
  end

  def flush
  end
end
`;

const CACHE = `class Cache
  def save
  end
end
`;

const S = "lib/service.rb#";
const STORE_ = "lib/store.rb#Store::";

describe("ruby field, local and bare calls", () => {
  test("ivar from initialize, bare own method, local from a constructor", async () => {
    const edges = await edgesOnBothPaths({
      "lib/store.rb": STORE,
      "lib/service.rb": `require_relative 'store'

class Service
  def initialize
    @store = Store.new
  end

  def run
    @store.persist
    check
    s = Store.new
    s.flush
  end

  def check
  end
end
`,
    });
    expect(from(edges, `${S}Service::run`).sort()).toEqual(
      [`${S}Service::check`, `${STORE_}flush`, `${STORE_}persist`].sort(),
    );
  });

  test("same method name on two classes links each ivar to its own class", async () => {
    const edges = await edgesOnBothPaths({
      "lib/store.rb": STORE,
      "lib/cache.rb": CACHE,
      "lib/service.rb": `require_relative 'store'
require_relative 'cache'

class Service
  def initialize
    @store = Store.new
    @cache = Cache.new
  end

  def run
    @store.save
    @cache.save
  end
end
`,
    });
    expect(from(edges, `${S}Service::run`).sort()).toEqual(
      ["lib/cache.rb#Cache::save", `${STORE_}save`].sort(),
    );
  });

  test("memoized ivars, safe navigation, T.new.m and namespaced types", async () => {
    const edges = await edgesOnBothPaths({
      "lib/store.rb": STORE,
      "lib/billing.rb": `module Billing
  class Ledger
    def post
    end
  end

  class Service
    def run
      @ledger ||= Ledger.new
      @ledger&.post
      Store.new.flush
      cached ||= Store.new
      cached.save
      l = Billing::Ledger.new
      l.post
      helper(1)
      helper
    end

    def helper(x = nil)
    end
  end
end
`,
    });
    expect(from(edges, "lib/billing.rb#Billing::Service::run").sort()).toEqual(
      [
        "lib/billing.rb#Billing::Ledger::post",
        "lib/billing.rb#Billing::Service::helper",
        `${STORE_}flush`,
        `${STORE_}save`,
      ].sort(),
    );
  });

  test("parameters, shadowed or reassigned locals and uncertain receivers link nothing", async () => {
    const edges = await edgesOnBothPaths({
      "lib/store.rb": STORE,
      "lib/cache.rb": CACHE,
      "lib/service.rb": `class Service
  def initialize
    @other = Store.new
  end

  def reset
    @other = nil
  end

  def self.build
    @store.persist
  end

  def run(check, items)
    @other.save
    check
    flush = 1
    flush
    items.each { |s| s.persist }
    s = Store.new
    s.flush
    t.flush
    t = Store.new
    [1].each { u = Store.new }
    u.flush
    v = Store.new
    v = Cache.new
    v.save
  end

  def check
  end

  def flush
  end
end

class Exposed
  attr_accessor :store

  def initialize
    @store = Store.new
  end

  def run
    @store.persist
  end
end

module Mixin
  def setup
    @store = Store.new
  end

  def run
    @store.persist
  end
end
`,
    });
    expect(from(edges, `${S}Service::build`)).toEqual([]);
    expect(from(edges, `${S}Exposed::run`)).toEqual([]);
    expect(from(edges, `${S}Mixin::run`)).toEqual([]);
    // `s` is also a block parameter, so even `s.flush` stays unlinked.
    expect(from(edges, `${S}Service::run`)).toEqual([]);
  });
});
