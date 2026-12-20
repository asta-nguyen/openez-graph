import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
} from "../packages/db/src/sqlite";
import { indexWorkspace } from "../packages/indexer/src";

const CLI = path.resolve(import.meta.dir, "../apps/cli/src/cli.ts");

const FILES: Record<string, string> = {
  "src/money.ts": "export function roundCents(n: number) {\n  return Math.round(n);\n}\n",
  "src/cart.ts":
    'import { roundCents } from "./money";\n\nexport function total() {\n  return roundCents(3);\n}\n',
  "src/checkout.ts":
    'import { total } from "./cart";\n\nexport function checkout() {\n  return total();\n}\n',
  "src/a.ts": "export function format() {\n  return 'a';\n}\n",
  "src/b.ts": "export function format() {\n  return 'b';\n}\n",
  "tests/cart.test.ts": 'import { total } from "../src/cart";\n\ntotal();\n',
};

describe("CLI impact, tests and path", () => {
  let tempRoot: string;
  let workspaceRoot: string;
  const originalRegistryDbPath = process.env.AI_MEMORY_REGISTRY_DB_PATH;

  beforeEach(async () => {
    closeRegistryDb();
    closeAllWorkspaceDbs();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-cli-graph-"));
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempRoot, "registry.sqlite");
    process.env.EMBEDDING_PROVIDER = "none";
    workspaceRoot = path.join(tempRoot, "workspace");
    for (const [relative, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(workspaceRoot, relative)), { recursive: true });
      fs.writeFileSync(path.join(workspaceRoot, relative), content);
    }
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id, mode: "full" });
    closeAllWorkspaceDbs();
    closeRegistryDb();
  });

  afterEach(() => {
    closeAllWorkspaceDbs();
    closeRegistryDb();
    if (originalRegistryDbPath === undefined) delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
    else process.env.AI_MEMORY_REGISTRY_DB_PATH = originalRegistryDbPath;
    delete process.env.EMBEDDING_PROVIDER;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const run = (args: string[], input?: string) =>
    spawnSync(process.execPath, [CLI, ...args], {
      cwd: workspaceRoot,
      encoding: "utf8",
      env: process.env,
      input,
    });

  test("impact lists callers by depth and keeps logs off stderr", () => {
    const result = run(["impact", "roundCents"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toBe(
      "Impact of roundCents (src/money.ts:1): 3 affected in 3 file(s), up to 3 hop(s).",
    );
    expect(lines).toContain("Depth 1 (1):");
    expect(lines).toContain("Depth 2 (2):");
    expect(lines).toContain("  tests/cart.test.ts top-level code [test]  calls src/cart.ts#total");
    expect(lines).toContain("  src/cart.ts:3 total  calls src/money.ts#roundCents");
    expect(lines).toContain("  src/checkout.ts:3 checkout  calls src/cart.ts#total");
  });

  test("impact --json prints the result, and exit codes tell not found and ambiguous apart", () => {
    const json = run(["impact", "total", "--json", "--depth", "1"]);
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.affected.map((entry: { label: string }) => entry.label)).toEqual([
      "checkout",
      "top-level code",
    ]);

    const missing = run(["impact", "noSuchThing", "--json"]);
    expect(missing.status).toBe(2);
    expect(JSON.parse(missing.stdout).unresolved).toEqual(["noSuchThing"]);

    const ambiguous = run(["impact", "format"]);
    expect(ambiguous.status).toBe(3);
    expect(ambiguous.stdout).toContain("'format' matches 2 symbols");

    const bad = run(["impact", "--json"]);
    expect(bad.status).toBe(1);
    expect(JSON.parse(bad.stdout).error.code).toBe("error");
  });

  test("tests --list prints test paths only, and reads targets from stdin", () => {
    const listed = run(["tests", "roundCents", "--list"]);
    expect(listed.status).toBe(0);
    expect(listed.stdout).toBe("tests/cart.test.ts\n");

    const piped = run(["tests", "--stdin"], "src/money.ts\n");
    expect(piped.status).toBe(0);
    expect(piped.stdout).toContain("tests/cart.test.ts  (calls, 2 hop(s))");
  });

  test("path prints the call chain with lines, and exits 2 when there is none", () => {
    const found = run(["path", "checkout", "roundCents"]);
    expect(found.status).toBe(0);
    expect(found.stdout.trim().split("\n")).toEqual([
      "checkout → roundCents: 2 hop(s), 1 shortest path(s)",
      "1. checkout (src/checkout.ts:3), calls at line 4",
      "   → total (src/cart.ts:3), calls at line 4",
      "   → roundCents (src/money.ts:1)",
    ]);

    const reverse = run(["path", "roundCents", "checkout", "--json"]);
    expect(reverse.status).toBe(2);
    expect(JSON.parse(reverse.stdout).reverse).toEqual({ found: true, length: 2 });

    const unknown = run(["path", "checkout", "nothing", "--json"]);
    expect(unknown.status).toBe(2);
    expect(JSON.parse(unknown.stdout).error.code).toBe("not_found");
  });
});
