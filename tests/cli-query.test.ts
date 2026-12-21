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

describe("CLI query, callers, callees, outline and context", () => {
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
      path.join(workspaceRoot, "src", "labels.ts"),
      "export function format(n: number) {\n  return String(n);\n}\n",
    );
    fs.writeFileSync(
      path.join(workspaceRoot, "src", "dates.ts"),
      "export function format(d: Date) {\n  return d.toISOString();\n}\n",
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
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("No symbol 'nothingHere'");
  });

  test("callees lists what a symbol calls, as text and JSON", () => {
    const found = run("callees", "total");
    expect(found.status).toBe(0);
    expect(found.stdout.trim().split("\n")).toEqual([
      "total (src/cart.ts:3): calls 1 symbol",
      "src/money.ts:1-3 roundCents",
    ]);
    expect(found.stderr).toBe("");

    const json = run("callees", "total", "--json");
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({
      symbol: "total",
      definition: { path: "src/cart.ts", startLine: 3, endLine: 5 },
      total: 1,
      callees: [{ label: "roundCents", path: "src/money.ts", startLine: 1, endLine: 3 }],
    });
  });

  test("a symbol that matches several definitions exits 3 and lists the others", () => {
    const text = run("callers", "format");
    expect(text.status).toBe(3);
    expect(text.stdout).toContain(
      "2 symbols match 'format'; the others (pass path:line to pick one):",
    );

    const json = run("callees", "format", "--json");
    expect(json.status).toBe(3);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.ambiguous).toBe(true);
    expect(parsed.definitionCount).toBe(2);
    expect(parsed.otherDefinitions).toHaveLength(1);
  });

  test("not found with --json prints a JSON error on stdout and exits 2", () => {
    for (const command of ["callers", "callees", "context"]) {
      const result = run(command, "nothingHere", "--json");
      expect(result.status).toBe(2);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout).error.code).toBe("not_found");
    }
    const outline = run("outline", "src/nope.ts", "--json");
    expect(outline.status).toBe(2);
    expect(JSON.parse(outline.stdout).error).toMatchObject({
      code: "not_found",
      path: "src/nope.ts",
    });
  });

  test("outline lists a file's symbols from the project root or a subdirectory", () => {
    const fromRoot = run("outline", "src/cart.ts");
    expect(fromRoot.status).toBe(0);
    expect(fromRoot.stdout).toContain("src/cart.ts");
    expect(fromRoot.stdout).toMatch(/function total \[L3-L5\]/);

    const fromSrc = spawnSync(process.execPath, [CLI, "outline", "cart.ts", "--json"], {
      cwd: path.join(workspaceRoot, "src"),
      encoding: "utf8",
      env: process.env,
    });
    expect(fromSrc.status).toBe(0);
    const parsed = JSON.parse(fromSrc.stdout);
    expect(parsed.path).toBe("src/cart.ts");
    expect(parsed.symbols.map((symbol: { name: string }) => symbol.name)).toContain("total");
  });

  test("context gives the symbol, its callers and callees, and full JSON", () => {
    const text = run("context", "roundCents");
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("[symbol: roundCents | src/money.ts:1-3]");
    expect(text.stdout).toContain("Callers (1):\n- src/cart.ts:3-5 total");

    const json = run("context", "roundCents", "--json");
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.symbol.label).toBe("roundCents");
    expect(parsed.symbol.snippet).toContain("Math.round");
    expect(parsed.totalCallers).toBe(1);
    expect(parsed.callers[0].label).toBe("total");
  });

  test("a bad option value exits 1 with a JSON error under --json", () => {
    const result = run("context", "roundCents", "--limit", "zero", "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe("error");
  });

  test("an unexpected failure still prints a JSON error under --json", () => {
    // A directory where the registry database should be makes every lookup fail.
    const brokenRegistry = path.join(tempRoot, "registry-dir");
    fs.mkdirSync(brokenRegistry);
    for (const args of [
      ["query", "roundCents"],
      ["callers", "roundCents"],
      ["callees", "total"],
      ["outline", "src/cart.ts"],
      ["context", "roundCents"],
    ]) {
      const result = spawnSync(process.execPath, [CLI, ...args, "--json"], {
        cwd: workspaceRoot,
        encoding: "utf8",
        env: { ...process.env, AI_MEMORY_REGISTRY_DB_PATH: brokenRegistry },
      });
      expect(result.status).toBe(1);
      const error = JSON.parse(result.stdout).error;
      expect(error.code).toBe("error");
      expect(error.message).not.toStartWith("Error: ");
    }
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

    const json = spawnSync(process.execPath, [CLI, "outline", "a.ts", "--json"], {
      cwd: elsewhere,
      encoding: "utf8",
      env: process.env,
    });
    expect(json.status).toBe(1);
    expect(JSON.parse(json.stdout).error.code).toBe("no_workspace");
  });
});
