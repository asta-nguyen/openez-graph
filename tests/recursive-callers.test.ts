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
  isSyntacticSelfCall,
  resetNativeParserCache,
} from "../packages/indexer/src/index-workspace";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { rmTempDir } from "./helpers/temp-cleanup";

/**
 * A function that calls itself lists itself as a caller. A call that only
 * resolves to its own caller by name (`self.items.len()` inside `len`) does not.
 */

const FILES: Record<string, string> = {
  "rec.ts": `export function fact(n: number): number {
  return n <= 1 ? 1 : n * fact(n - 1);
}
export class Walker {
  run(n: number): number {
    return n ? this.run(n - 1) : 0;
  }
}
`,
  "rec.py": `def walk(n):
    if n:
        return walk(n - 1)
    return 0


class Tree:
    def size(self, node):
        return 1 + self.size(node.left)

    def get(self, key):
        return self.store.get(key)
`,
  "rec.go": `package rec

type List struct{ next *List }

func gcd(a, b int) int {
	if b == 0 {
		return a
	}
	return gcd(b, a%b)
}

func (l *List) Len() int {
	if l.next == nil {
		return 1
	}
	return 1 + l.Len()
}
`,
  "src/lib.rs": `pub fn fib(n: u32) -> u32 {
    if n < 2 {
        return n;
    }
    fib(n - 1) + fib(n - 2)
}

pub struct Bag {
    items: Vec<u32>,
}

impl Bag {
    pub fn depth(&self, n: u32) -> u32 {
        if n == 0 { 0 } else { self.depth(n - 1) }
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }
}
`,
  "Cargo.toml": `[package]
name = "rec"
version = "0.1.0"
`,
  "Rec.java": `class Rec {
    int fact(int n) {
        return n <= 1 ? 1 : n * fact(n - 1);
    }
}
`,
  "rec.rb": `def fact(n)
  n <= 1 ? 1 : n * fact(n - 1)
end
`,
  "rec.swift": `func fact(_ n: Int) -> Int {
    return n <= 1 ? 1 : n * fact(n - 1)
}
`,
  "rec.zig": `fn zfact(n: u32) u32 {
    return if (n <= 1) 1 else n * zfact(n - 1);
}
`,
};

const cleanups: Array<() => void> = [];

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  for (const cleanup of cleanups.splice(0)) cleanup();
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.EMBEDDING_PROVIDER;
  resetNativeParserCache();
});

async function selfEdges(): Promise<string[]> {
  const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-rec-reg-"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-rec-ws-"));
  cleanups.push(() => {
    rmTempDir(registryRoot);
    rmTempDir(workspaceRoot);
  });
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
  process.env.EMBEDDING_PROVIDER = "none";
  closeRegistryDb();
  closeAllWorkspaceDbs();
  resetNativeParserCache();
  for (const [file, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(workspaceRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, file), content);
  }
  const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
  await indexWorkspace({ workspaceId: workspace.id });
  await ensureGraphReady(workspace.id);
  const rows = await createWorkspaceRepository(workspaceRoot).queryRaw(
    `SELECT n.label AS label, n.metadata AS meta
       FROM graph_edges e JOIN graph_nodes n ON n.id = e.from_node_id
      WHERE e.type = 'calls' AND e.from_node_id = e.to_node_id`,
  );
  return (rows as Array<{ label: string; meta: string }>)
    .map((row) => `${JSON.parse(row.meta).filePath}#${row.label}`)
    .sort();
}

describe("recursive callers", () => {
  test("self calls become self edges, name collisions do not", async () => {
    expect(await selfEdges()).toEqual(
      [
        "Rec.java#Rec::fact",
        "rec.go#List::Len",
        "rec.go#gcd",
        "rec.py#Tree::size",
        "rec.py#walk",
        "rec.rb#fact",
        "rec.swift#fact",
        "rec.ts#Walker.run",
        "rec.ts#fact",
        "rec.zig#zfact",
        "src/lib.rs#Bag::depth",
        "src/lib.rs#fib",
      ].sort(),
    );
  });

  test("isSyntacticSelfCall", () => {
    expect(isSyntacticSelfCall("walk", "walk")).toBe(true);
    expect(isSyntacticSelfCall("Tree::size", "self.size")).toBe(true);
    expect(isSyntacticSelfCall("S::mk", "Self::mk")).toBe(true);
    expect(isSyntacticSelfCall("K.run", "this.run")).toBe(true);
    expect(isSyntacticSelfCall("Tree::get", "self.store.get")).toBe(false);
    expect(isSyntacticSelfCall("Bag::len", "self.items.len")).toBe(false);
    expect(isSyntacticSelfCall("Bag::len", "len")).toBe(false);
    expect(isSyntacticSelfCall("Rec::fact", "fact", "java")).toBe(true);
    expect(isSyntacticSelfCall("walk", "self.walk")).toBe(false);
  });
});
