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

describe("CLI query and callers", () => {
  let tempRoot: string;
  let workspaceRoot: string;
  const originalRegistryDbPath = process.env.AI_MEMORY_REGISTRY_DB_PATH;

  beforeEach(async () => {
    closeRegistryDb();
    closeAllWorkspaceDbs();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-cli-query-"));
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempRoot, "registry.sqlite");
    process.env.EMBEDDING_PROVIDER = "none";
    workspaceRoot = path.join(tempRoot, "workspace");
    fs.mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceRoot, "src", "money.ts"),
      "export function roundCents(n: number) {\n  return Math.round(n);\n}\n",
    );
    fs.writeFileSync(
      path.join(workspaceRoot, "src", "cart.ts"),
      'import { roundCents } from "./money";\n\nexport function total() {\n  return roundCents(3);\n}\n',
    );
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

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], {
      cwd: workspaceRoot,
      encoding: "utf8",
      env: process.env,
    });

  test("query prints the symbol card and keeps progress logs off stderr", () => {
    const result = run("query", "roundCents");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[symbol: roundCents | src/money.ts:1-3]");
    expect(result.stdout).toContain("- src/cart.ts:4 total");
    expect(result.stdout).toContain("1\texport function roundCents(n: number) {");
    expect(result.stderr).toBe("");
  });

  test("query --json returns the result object", () => {
    const result = run("query", "what", "calls", "roundCents", "--json");
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.symbol.totalCallers).toBe(1);
    expect(parsed.sources[0].path).toBe("src/cart.ts");
  });

  test("callers lists call sites and fails clearly for an unknown symbol", () => {
    const found = run("callers", "roundCents");
    expect(found.status).toBe(0);
    expect(found.stdout.trim().split("\n")).toEqual([
      "roundCents (src/money.ts:1): 1 caller, 1 call site",
      "src/cart.ts:4 total",
    ]);

    const missing = run("callers", "nothingHere");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("No symbol 'nothingHere'");
  });

  test("outside a workspace it points to grep instead", () => {
    const elsewhere = path.join(tempRoot, "elsewhere");
    fs.mkdirSync(elsewhere);
    const result = spawnSync(process.execPath, [CLI, "query", "anything"], {
      cwd: elsewhere,
      encoding: "utf8",
      env: process.env,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("use grep instead");
  });
});
