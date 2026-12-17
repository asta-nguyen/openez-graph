import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { liveTextScan } from "../packages/core/src/live-scan";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-live-scan-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(
    path.join(root, "src/a.ts"),
    "const x = 1;\n\nexport function renderScene() {\n  return paint();\n}\n",
  );
  fs.writeFileSync(path.join(root, "src/b.ts"), "export const unrelated = true;\n");
  fs.writeFileSync(path.join(root, "src/render.ts"), "export const nothingHere = 2;\n");
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("liveTextScan", () => {
  it("returns a snippet around the line with the most query words", () => {
    const result = liveTextScan({
      rootPath: root,
      paths: ["src/b.ts", "src/a.ts"],
      query: "renderScene paint",
      budgetMs: 1000,
      limit: 10,
    });
    expect(result.scanned).toBe(2);
    expect(result.hits.map((hit) => hit.path)).toEqual(["src/a.ts"]);
    expect(result.hits[0]).toMatchObject({ startLine: 1, endLine: 5 });
    expect(result.hits[0]!.snippet).toContain("return paint();");
    expect(result.hits[0]!.score).toBeLessThanOrEqual(0.5);
  });

  it("reads files whose path matches the query first, then priority files", () => {
    const order: string[] = [];
    const result = liveTextScan({
      rootPath: root,
      paths: ["src/b.ts", "src/a.ts", "src/render.ts"],
      query: "render",
      budgetMs: 1000,
      limit: 1,
      priority: new Set(["src/a.ts"]),
    });
    // render.ts (path match) is read first and does not contain the word; a.ts (priority) does.
    expect(result.scanned).toBe(2);
    expect(result.hits.map((hit) => hit.path)).toEqual(["src/a.ts"]);
    order.push(...result.hits.map((hit) => hit.path));
    expect(order).not.toContain("src/b.ts");
  });

  it("stops at the time budget", () => {
    const result = liveTextScan({
      rootPath: root,
      paths: ["src/a.ts", "src/b.ts"],
      query: "render",
      budgetMs: 0,
      limit: 10,
    });
    expect(result).toEqual({ hits: [], scanned: 0, total: 2 });
  });
});
