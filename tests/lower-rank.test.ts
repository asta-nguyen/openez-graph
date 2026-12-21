import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { codeContext, symbolCard } from "../packages/core/src/graph";
import { readOpenezIgnore, splitOpenezIgnore } from "../packages/core/src/ignore-rules";
import { loadRankRules, parseRankRules, sinkLowered } from "../packages/core/src/rank-rules";
import { codeQuery, lowerScores } from "../packages/core/src/retrieval";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
} from "../packages/db/src/sqlite";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";
import { rmTempDir } from "./helpers/temp-cleanup";

describe("splitOpenezIgnore", () => {
  it("separates ~ lines from skip patterns", () => {
    const split = splitOpenezIgnore("# c\nvendor/\n~tests/fixtures/\n  ~ docs/old/\n\\~lock\n");
    expect(split.lower).toBe("tests/fixtures/\ndocs/old/");
    expect(split.ignore).toBe("# c\nvendor/\n\\~lock\n");
  });
});

describe("parseRankRules", () => {
  it("lowers what a pattern matches, with .gitignore anchoring", () => {
    const rules = parseRankRules("tests/fixtures/\n*.snap\ndocs/archive");
    expect(rules.empty).toBe(false);
    expect(rules.isLowered("tests/fixtures/a.ts")).toBe(true);
    expect(rules.isLowered("tests/fixtures/deep/b.ts")).toBe(true);
    expect(rules.isLowered("src/tests/fixtures/a.ts")).toBe(false);
    expect(rules.isLowered("tests/fixtures.ts")).toBe(false);
    expect(rules.isLowered("ui/__snapshots__/x.snap")).toBe(true);
    expect(rules.isLowered("docs/archive/v1.md")).toBe(true);
    expect(rules.isLowered("src/app.ts")).toBe(false);
  });

  it("lets a ! line put one path under a lowered directory back", () => {
    const rules = parseRankRules("docs/old/\n!docs/old/keep.md");
    expect(rules.isLowered("docs/old/gone.md")).toBe(true);
    expect(rules.isLowered("docs/old/keep.md")).toBe(false);
    // The deepest matching path decides, whatever the line order.
    const earlier = parseRankRules("!docs/old/keep/\ndocs/old/");
    expect(earlier.isLowered("docs/old/keep/a.md")).toBe(false);
    expect(earlier.isLowered("docs/old/a.md")).toBe(true);
  });

  it("is empty without lines", () => {
    expect(parseRankRules("").empty).toBe(true);
    expect(parseRankRules("# only a comment").isLowered("a.ts")).toBe(false);
  });
});

describe("sinkLowered and lowerScores", () => {
  const rules = parseRankRules("fixtures/");
  const entries = [
    { item: { path: "fixtures/a.ts" }, score: 0.9 },
    { item: { path: "src/a.ts" }, score: 0.5 },
    { item: { path: "fixtures/b.ts" }, score: 0.4 },
    { item: { path: "src/b.ts" }, score: 0.3 },
  ];

  it("moves lowered entries after the others, keeping each group's order", () => {
    expect(sinkLowered(entries, rules, (e) => e.item.path).map((e) => e.item.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "fixtures/a.ts",
      "fixtures/b.ts",
    ]);
    expect(sinkLowered(entries, parseRankRules(""), (e) => e.item.path)).toBe(entries);
  });

  it("scales lowered scores below the lowest other score, so sorting by score agrees", () => {
    const scored = lowerScores(
      sinkLowered(entries, rules, (e) => e.item.path),
      rules,
    );
    const expected = [0.5, 0.3, 0.15, 0.4 / 6];
    scored.forEach((entry, index) => expect(entry.score).toBeCloseTo(expected[index]!, 10));
    const byScore = [...scored].sort((a, b) => b.score - a.score).map((e) => e.item.path);
    expect(byScore).toEqual(scored.map((e) => e.item.path));
  });

  it("leaves scores alone when everything is lowered", () => {
    const all = entries.filter((e) => e.item.path.startsWith("fixtures/"));
    expect(lowerScores(all, rules)).toBe(all);
  });
});

describe("loadRankRules", () => {
  let root: string;
  let outside: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-rank-"));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "openez-rank-outside-"));
  });
  afterEach(() => {
    rmTempDir(root);
    rmTempDir(outside);
  });

  it("reads ~ lines and picks up changes without a restart", () => {
    expect(loadRankRules(root).empty).toBe(true);
    fs.writeFileSync(path.join(root, ".openezignore"), "vendor/\n~fixtures/\n");
    expect(loadRankRules(root).isLowered("fixtures/a.ts")).toBe(true);
    expect(loadRankRules(root).isLowered("vendor/a.ts")).toBe(false);
    fs.writeFileSync(path.join(root, ".openezignore"), "vendor/\n~docs/old/\n# longer now\n");
    expect(loadRankRules(root).isLowered("fixtures/a.ts")).toBe(false);
    expect(loadRankRules(root).isLowered("docs/old/a.md")).toBe(true);
    // Same size, written at once: the content decides, not the size or time.
    fs.writeFileSync(path.join(root, ".openezignore"), "~aa/\n");
    expect(loadRankRules(root).isLowered("aa/x.ts")).toBe(true);
    fs.writeFileSync(path.join(root, ".openezignore"), "~bb/\n");
    expect(loadRankRules(root).isLowered("aa/x.ts")).toBe(false);
    expect(loadRankRules(root).isLowered("bb/x.ts")).toBe(true);
    fs.rmSync(path.join(root, ".openezignore"));
    expect(loadRankRules(root).empty).toBe(true);
  });

  it("ignores a .openezignore that links outside the root, a directory or a huge file", () => {
    fs.writeFileSync(path.join(outside, "patterns"), "~src/\n");
    fs.symlinkSync(path.join(outside, "patterns"), path.join(root, ".openezignore"));
    expect(readOpenezIgnore(root)).toBe("");
    expect(loadRankRules(root).empty).toBe(true);

    fs.rmSync(path.join(root, ".openezignore"));
    fs.mkdirSync(path.join(root, ".openezignore"));
    expect(readOpenezIgnore(root)).toBe("");

    fs.rmSync(path.join(root, ".openezignore"), { recursive: true });
    fs.writeFileSync(path.join(root, ".openezignore"), `~src/\n${"#".repeat(300 * 1024)}\n`);
    expect(readOpenezIgnore(root)).toBe("");
    expect(loadRankRules(root).empty).toBe(true);
  });
});

describe("lowered paths in results", () => {
  let registryRoot: string;
  let workspaceRoot: string;
  let workspaceId: string;

  beforeEach(() => {
    registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-lower-registry-"));
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-lower-workspace-"));
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
    process.env.EMBEDDING_PROVIDER = "none";
    closeRegistryDb();
    closeAllWorkspaceDbs();
  });

  afterEach(() => {
    closeAllWorkspaceDbs();
    closeRegistryDb();
    rmTempDir(registryRoot);
    rmTempDir(workspaceRoot);
    delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
    delete process.env.EMBEDDING_PROVIDER;
  });

  function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(path.join(workspaceRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, file), content);
  }

  async function index() {
    const workspace = await createRegistryRepository().ensureWorkspace({
      rootPath: workspaceRoot,
    });
    workspaceId = workspace.id;
    await indexWorkspace({ workspaceId });
  }

  const paths = (result: { sources: Array<{ path: string }> }) =>
    result.sources.map((source) => source.path);

  // The fixture copies repeat the query words, so they win on text alone.
  function writeProject() {
    write(
      "src/invoice.ts",
      "export function computeInvoiceTotal(lines: number[]) {\n  return lines.reduce((a, b) => a + b, 0);\n}\n",
    );
    write(
      "src/checkout.ts",
      'import { computeInvoiceTotal } from "./invoice";\nexport function checkout() {\n  return computeInvoiceTotal([1, 2]);\n}\n',
    );
    for (const n of [1, 2, 3]) {
      write(
        `examples/invoice-${n}.ts`,
        `// invoice total invoice total invoice total ${n}\nexport function computeInvoiceTotal() {\n  return ${n}; // invoice total\n}\nexport function useIt${n}() { return computeInvoiceTotal(); }\n`,
      );
    }
  }

  it("puts lowered files after the others in code_query, without a reindex", async () => {
    writeProject();
    await index();
    const query = "invoice total";
    const search = () =>
      codeQuery({ workspaceId, query, recordMetrics: false, ensureGraph: ensureGraphReady });

    const before = paths(await search());
    expect(before[0]).toStartWith("examples/");

    fs.writeFileSync(path.join(workspaceRoot, ".openezignore"), "~examples/\n");
    const result = await search();
    const after = paths(result);
    const firstLowered = after.findIndex((p) => p.startsWith("examples/"));
    expect(after[0]).toBe("src/invoice.ts");
    expect(firstLowered).toBeGreaterThan(0);
    expect(after.slice(firstLowered).every((p) => p.startsWith("examples/"))).toBe(true);
    // Still in the results, marked, and their scores sit below every other file's.
    expect(after.filter((p) => p.startsWith("examples/")).length).toBeGreaterThan(0);
    for (const source of result.sources)
      expect(source.lowered === true).toBe(source.path.startsWith("examples/"));
    const scores = result.sources.map((source) => source.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);

    // The text-only path (dashboard search) too.
    const fts = await codeQuery({
      workspaceId,
      query,
      recordMetrics: false,
      skipGraphExpand: true,
    });
    expect(paths(fts)[0]).toBe("src/invoice.ts");
  });

  it("returns lowered files when nothing else matches", async () => {
    writeProject();
    write(".openezignore", "~examples/\n");
    await index();
    const result = await codeQuery({
      workspaceId,
      query: "useIt2",
      recordMetrics: false,
      skipGraphExpand: true,
    });
    expect(paths(result)[0]).toBe("examples/invoice-2.ts");
  });

  it("picks a definition outside lowered paths for a shared name, and lists lowered callers last", async () => {
    writeProject();
    await index();
    await ensureGraphReady(workspaceId);

    fs.writeFileSync(path.join(workspaceRoot, ".openezignore"), "~src/\n");
    const loweredSrc = await codeContext({ workspaceId, symbolOrPath: "computeInvoiceTotal" });
    expect(loweredSrc.symbol?.path).toStartWith("examples/");

    fs.writeFileSync(path.join(workspaceRoot, ".openezignore"), "~examples/\n");
    const context = await codeContext({ workspaceId, symbolOrPath: "computeInvoiceTotal" });
    expect(context.symbol?.path).toBe("src/invoice.ts");
    expect(context.otherDefinitions?.length).toBe(3);

    const card = await symbolCard({
      workspaceId,
      reference: "computeInvoiceTotal",
      maxTokens: 2000,
      readLines: (file) => fs.readFileSync(path.join(workspaceRoot, file), "utf8").split("\n"),
    });
    expect(card?.definition.path).toBe("src/invoice.ts");
    expect(card?.text).toContain("Shown: the first by file not lowered in .openezignore");
  });

  it("orders callers with lowered ones last", async () => {
    write("src/core.ts", "export function sharedCore() { return 1; }\n");
    write(
      "a-fixture/use.ts",
      'import { sharedCore } from "../src/core";\nexport function fixtureUse() { return sharedCore(); }\n',
    );
    write(
      "src/use.ts",
      'import { sharedCore } from "./core";\nexport function realUse() { return sharedCore(); }\n',
    );
    write(".openezignore", "~a-fixture/\n");
    await index();
    await ensureGraphReady(workspaceId);
    const context = await codeContext({ workspaceId, symbolOrPath: "sharedCore" });
    expect(context.callers.map((caller) => caller.path)).toEqual([
      "src/use.ts",
      "a-fixture/use.ts",
    ]);
  });

  it("keeps normal callers that come after many lowered ones", async () => {
    write("src/core.ts", "export function sharedCore() { return 1; }\n");
    for (const n of [1, 2, 3, 4, 5])
      write(
        `a-fixture/use${n}.ts`,
        `import { sharedCore } from "../src/core";\nexport function fixtureUse${n}() { return sharedCore(); }\n`,
      );
    write(
      "z-src/use.ts",
      'import { sharedCore } from "../src/core";\nexport function realUse() { return sharedCore(); }\n',
    );
    write(".openezignore", "~a-fixture/\n");
    await index();
    await ensureGraphReady(workspaceId);
    const context = await codeContext({ workspaceId, symbolOrPath: "sharedCore", limit: 3 });
    expect(context.totalCallers).toBe(6);
    expect(context.callers[0]?.path).toBe("z-src/use.ts");
  });
});
