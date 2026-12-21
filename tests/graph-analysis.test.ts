import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { affectedTests, callPath, codeImpact } from "../packages/core/src/graph-analysis";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady, indexWorkspace } from "../packages/indexer/src";

// money.roundCents <- tax.tax <- cart.total <- checkout.checkout
//                  <- cart.total (direct)
// Tests: money.test (top-level call), cart.test (testTotal + top-level call),
// shape.test (imports tax.ts, never calls it), other.test (calls cart.unrelated).
const FILES: Record<string, string> = {
  "src/money.ts": "export function roundCents(n: number) {\n  return Math.round(n);\n}\n",
  "src/tax.ts":
    'import { roundCents } from "./money";\n\nexport function tax(n: number) {\n  return roundCents(n * 0.1);\n}\n',
  "src/cart.ts": [
    'import { roundCents } from "./money";',
    'import { tax } from "./tax";',
    "",
    "export function total(n: number) {",
    "  return roundCents(n) + tax(n);",
    "}",
    "",
    "export function unrelated() {",
    "  return 1;",
    "}",
    "",
  ].join("\n"),
  "src/checkout.ts":
    'import { total } from "./cart";\n\nexport function checkout() {\n  return total(5);\n}\n',
  "src/shapes.ts":
    "export class Shape {\n  area() {\n    return 0;\n  }\n}\n\nexport class Square extends Shape {\n  area() {\n    return 4;\n  }\n}\n",
  "src/scene.ts":
    "export function render() {\n  return 1;\n}\n\nexport class Scene {\n  render() {\n    return render();\n  }\n}\n",
  "tests/money.test.ts": 'import { roundCents } from "../src/money";\n\nroundCents(1.5);\n',
  "tests/cart.test.ts": [
    'import { total } from "../src/cart";',
    "",
    "export function testTotal() {",
    "  return total(1);",
    "}",
    "",
    "total(2);",
    "",
  ].join("\n"),
  "tests/shape.test.ts":
    'import * as taxModule from "../src/tax";\n\nexport const kept = taxModule;\n',
  "tests/other.test.ts": 'import { unrelated } from "../src/cart";\n\nunrelated();\n',
};

describe("impact, affected tests and call paths", () => {
  let tempRoot: string;
  let workspaceRoot: string;
  let workspaceId: string;
  const originalRegistryDbPath = process.env.AI_MEMORY_REGISTRY_DB_PATH;

  beforeEach(async () => {
    closeRegistryDb();
    closeAllWorkspaceDbs();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-graph-analysis-"));
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempRoot, "registry.sqlite");
    process.env.EMBEDDING_PROVIDER = "none";
    workspaceRoot = path.join(tempRoot, "workspace");
    for (const [relative, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(workspaceRoot, relative)), { recursive: true });
      fs.writeFileSync(path.join(workspaceRoot, relative), content);
    }
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    workspaceId = workspace.id;
    await indexWorkspace({ workspaceId, mode: "full" });
    await ensureGraphReady(workspaceId);
  });

  afterEach(() => {
    closeAllWorkspaceDbs();
    closeRegistryDb();
    if (originalRegistryDbPath === undefined) delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
    else process.env.AI_MEMORY_REGISTRY_DB_PATH = originalRegistryDbPath;
    delete process.env.EMBEDDING_PROVIDER;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("impact walks callers transitively, once each, at the shortest depth", async () => {
    const result = await codeImpact({ workspaceId, targets: ["roundCents"] });
    expect(result.changed).toEqual([
      { label: "roundCents", path: "src/money.ts", startLine: 1, endLine: 3, kind: "function" },
    ]);
    const summary = result.affected.map((entry) => [
      entry.label,
      entry.path,
      entry.depth,
      entry.via,
    ]);
    expect(summary).toContainEqual(["total", "src/cart.ts", 1, "src/money.ts#roundCents"]);
    expect(summary).toContainEqual(["tax", "src/tax.ts", 1, "src/money.ts#roundCents"]);
    expect(summary).toContainEqual(["checkout", "src/checkout.ts", 2, "src/cart.ts#total"]);
    expect(summary).toContainEqual([
      "top-level code",
      "tests/money.test.ts",
      1,
      "src/money.ts#roundCents",
    ]);
    // total is reached at depth 1 directly and at depth 2 through tax: listed once.
    expect(result.affected.filter((entry) => entry.label === "total")).toHaveLength(1);
    // Non-test code comes before test code at the same depth.
    const depthOne = result.affected.filter((entry) => entry.depth === 1);
    expect(depthOne.at(-1)?.test).toBe(true);
    expect(result.byDepth[0]).toEqual({ depth: 1, count: depthOne.length });
    expect(result.files[0]?.minDepth).toBe(1);
    expect(result.truncated).toBe(false);
  });

  test("impact respects depth and limit, and reports unknown names", async () => {
    const shallow = await codeImpact({ workspaceId, targets: ["roundCents"], depth: 1 });
    expect(shallow.affected.every((entry) => entry.depth === 1)).toBe(true);
    expect(shallow.affected.some((entry) => entry.label === "checkout")).toBe(false);

    const limited = await codeImpact({ workspaceId, targets: ["roundCents"], limit: 1 });
    expect(limited.affected).toHaveLength(1);
    expect(limited.totalAffected).toBeGreaterThan(1);
    expect(limited.truncated).toBe(true);

    const unknown = await codeImpact({ workspaceId, targets: ["noSuchSymbol"] });
    expect(unknown.unresolved).toEqual(["noSuchSymbol"]);
    expect(unknown.affected).toEqual([]);
  });

  test("impact of a type includes its subtypes", async () => {
    const result = await codeImpact({ workspaceId, targets: ["src/shapes.ts#Shape"] });
    const square = result.affected.find((entry) => entry.label === "Square");
    expect(square?.relation).toBe("extends");
  });

  test("a file target seeds every symbol it defines", async () => {
    const result = await codeImpact({ workspaceId, targets: ["src/cart.ts"] });
    const changed = result.changed.map((node) => node.label);
    expect(changed).toContain("total");
    expect(changed).toContain("unrelated");
    expect(result.affected.map((entry) => entry.label)).toContain("checkout");
  });

  test("affected tests follow calls, direct imports and changed test files", async () => {
    const result = await affectedTests({ workspaceId, targets: ["roundCents"] });
    const byPath = new Map(result.tests.map((file) => [file.path, file]));
    expect(byPath.get("tests/money.test.ts")).toMatchObject({ reason: "calls", depth: 1 });
    const cart = byPath.get("tests/cart.test.ts");
    expect(cart).toMatchObject({ reason: "calls", depth: 2 });
    expect(cart?.cases).toEqual([{ label: "testTotal", startLine: 3 }]);
    expect(cart?.chain?.at(-1)).toBe("src/money.ts#roundCents");
    // other.test only calls `unrelated`; shape.test imports tax.ts, not money.ts.
    expect(byPath.has("tests/other.test.ts")).toBe(false);
    expect(byPath.has("tests/shape.test.ts")).toBe(false);

    const viaImport = await affectedTests({ workspaceId, targets: ["tax"] });
    expect(viaImport.tests.find((file) => file.path === "tests/shape.test.ts")?.reason).toBe(
      "imports",
    );
    const noImports = await affectedTests({ workspaceId, targets: ["tax"], imports: false });
    expect(noImports.tests.some((file) => file.path === "tests/shape.test.ts")).toBe(false);

    const changedTest = await affectedTests({ workspaceId, targets: ["tests/cart.test.ts"] });
    expect(changedTest.tests[0]).toEqual({ path: "tests/cart.test.ts", reason: "changed" });
  });

  test("affected tests and impact read the git diff", async () => {
    const git = (command: string) => execSync(command, { cwd: workspaceRoot, stdio: "ignore" });
    git("git init");
    fs.appendFileSync(path.join(workspaceRoot, ".git/info/exclude"), ".openez/\n");
    git("git config user.name 'Tester'");
    git("git config user.email 'tester@example.com'");
    git("git add . && git commit -m initial");
    fs.writeFileSync(
      path.join(workspaceRoot, "src/tax.ts"),
      'import { roundCents } from "./money";\n\nexport function tax(n: number) {\n  return roundCents(n * 0.2);\n}\n',
    );
    await indexWorkspace({ workspaceId, mode: "incremental" });
    await ensureGraphReady(workspaceId);

    const impact = await codeImpact({ workspaceId, diff: true });
    expect(impact.changedFiles).toEqual(["src/tax.ts"]);
    expect(impact.changed.map((node) => node.label)).toEqual(["tax"]);
    expect(impact.affected.find((entry) => entry.label === "total")?.depth).toBe(1);
    expect(impact.affected.find((entry) => entry.label === "checkout")?.depth).toBe(2);

    const tests = await affectedTests({ workspaceId, diff: true });
    expect(tests.tests.map((file) => [file.path, file.reason])).toEqual([
      ["tests/cart.test.ts", "calls"],
      ["tests/shape.test.ts", "imports"],
    ]);

    await expect(codeImpact({ workspaceId, diff: true, targets: ["tax"] })).rejects.toThrow(
      /not both/,
    );
    await expect(codeImpact({ workspaceId })).rejects.toThrow(/at least one/);
  });

  test("call path returns the shortest directed route with call lines", async () => {
    const result = await callPath({ workspaceId, from: "checkout", to: "roundCents" });
    expect(result.found).toBe(true);
    expect(result.length).toBe(2);
    expect(result.paths).toHaveLength(1);
    expect(result.paths[0]!.map((step) => [step.label, step.callLine])).toEqual([
      ["checkout", 4],
      ["total", 5],
      ["roundCents", undefined],
    ]);
    expect(result.paths[0]![0]!.relation).toBe("calls");
  });

  test("call path lists every shortest path up to the limit", async () => {
    // total -> roundCents directly (1 hop); checkout -> total -> tax -> roundCents is longer.
    const result = await callPath({ workspaceId, from: "total", to: "roundCents" });
    expect(result.length).toBe(1);
    expect(result.totalPaths).toBe(1);
  });

  test("call path from a file to a symbol it defines walks from its other symbols", async () => {
    const result = await callPath({ workspaceId, from: "src/scene.ts", to: "src/scene.ts#render" });
    expect(result.found).toBe(true);
    expect(result.length).toBe(1);
    expect(result.paths[0]!.map((step) => step.label)).toEqual(["Scene.render", "render"]);
  });

  test("impact of a top-level change lists the files that import it", async () => {
    const git = (command: string) => execSync(command, { cwd: workspaceRoot, stdio: "ignore" });
    git("git init");
    fs.appendFileSync(path.join(workspaceRoot, ".git/info/exclude"), ".openez/\n");
    git("git config user.name 'Tester'");
    git("git config user.email 'tester@example.com'");
    git("git add . && git commit -m initial");
    fs.appendFileSync(path.join(workspaceRoot, "src/money.ts"), "\nexport const CENTS = 100;\n");
    await indexWorkspace({ workspaceId, mode: "incremental" });
    await ensureGraphReady(workspaceId);

    const impact = await codeImpact({ workspaceId, diff: true });
    expect(impact.changed).toContainEqual({
      label: "src/money.ts",
      path: "src/money.ts",
      scope: "file",
    });
    const importers = impact.affected
      .filter((entry) => entry.relation === "imports")
      .map((entry) => entry.path);
    expect(importers).toEqual(["src/cart.ts", "src/tax.ts", "tests/money.test.ts"]);

    await expect(codeImpact({ workspaceId, ref: "HEAD", staged: true })).rejects.toThrow(
      /Cannot combine a git ref with staged changes/,
    );
  });

  test("call path reports the reverse direction and unknown names", async () => {
    const reverse = await callPath({ workspaceId, from: "roundCents", to: "checkout" });
    expect(reverse.found).toBe(false);
    expect(reverse.reverse).toEqual({ found: true, length: 2 });
    expect(reverse.hint).toMatch(/Swap them/);

    const none = await callPath({ workspaceId, from: "unrelated", to: "roundCents" });
    expect(none.found).toBe(false);
    expect(none.reverse).toBeUndefined();

    const unknown = await callPath({ workspaceId, from: "checkout", to: "nothingHere" });
    expect(unknown.unresolved).toEqual(["nothingHere"]);
  });
});
